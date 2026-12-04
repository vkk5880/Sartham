import fs from 'node:fs';
import path from 'node:path';
import { sql } from '@payloadcms/db-sqlite';
import { APIError } from 'payload';
import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeChangeHook,
  CollectionBeforeDeleteHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
  PayloadRequest,
} from 'payload';
import {
  CustomSchemaDefinitionSchema,
  LocaleCodeSchema,
  StorageEngineIdSchema,
  SupportedLocalesSchema,
} from '@sartham/sdk/schemas/customEntryContracts';
import { hasRole, isEditorOrAdmin } from '@/lib/auth/access';
import { schedulePostCommitPurge } from '@/lib/cache/purge';
import { getCmsDataDir } from '@/lib/paths';
import { getDynamicTableName } from '@/lib/schemas/ddl';
import { getActivePostgresSchema } from '@/lib/schemas/migrationRunner';

export const CUSTOM_SCHEMAS_SLUG = '_custom_schemas';
const IMMUTABLE_FIELDS = ['slug', 'storageEngine', 'ownerKind', 'ownerId'] as const;
const DEFINITION_KEYS = [
  'slug',
  'label',
  'singularLabel',
  'description',
  'storageEngine',
  'ownerKind',
  'ownerId',
  'fields',
  'rbacRules',
  'indexes',
  'puckTemplateSlug',
  'liveSlotTemplate',
  'status',
  'defaultLocale',
  'supportedLocales',
] as const;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

type Ctx = Record<string, unknown> | undefined;
type SQL = ReturnType<typeof sql>;
type AnyDoc = Record<string, unknown>;

/** Superadmin plus the trusted lifecycle flag. Every other caller fails closed. */
export const canMutateCustomSchemas = ({ req }: { req: PayloadRequest }): boolean =>
  hasRole(req?.user, 'superadmin') && (req?.context as Ctx)?.viaSchemaLifecycle === true;

export function validateStorageEngineField(value: unknown): true | string {
  if (value === undefined || value === null || value === '') return true;
  return StorageEngineIdSchema.safeParse(value).success ? true : 'Invalid storage engine id.';
}

/** Empty is allowed (the schema falls back to `en`). Otherwise a valid locale code. */
export function validateDefaultLocaleField(value: unknown): true | string {
  if (value === undefined || value === null || value === '') return true;
  return LocaleCodeSchema.safeParse(value).success ? true : 'Invalid default locale.';
}

/** Empty is allowed. Otherwise 1 to 32 distinct valid locale codes. */
export function validateSupportedLocalesField(value: unknown): true | string {
  if (value === undefined || value === null) return true;
  return SupportedLocalesSchema.safeParse(value).success ? true : 'Invalid supported locales.';
}

// ---------------------------------------------------------------------------
// Read-only SQL helpers (no DDL here)
// ---------------------------------------------------------------------------

async function dbHandle(req: PayloadRequest): Promise<{ handle: any; dialect: 'sqlite' | 'postgres'; schemaName: string }> {
  const db = req.payload.db as any;
  const txId = req.transactionID instanceof Promise ? await req.transactionID : req.transactionID;
  const handle = (txId !== undefined && txId !== null && db.sessions?.[txId]?.db) || db.drizzle;
  const dialect = db.name === 'postgres' ? 'postgres' : 'sqlite';
  // The same resolution the DDL runner uses: `schemaName`, then the pool's `search_path`, then `public`.
  return { handle, dialect, schemaName: dialect === 'postgres' ? getActivePostgresSchema(req.payload) : 'public' };
}

async function selectRows(req: PayloadRequest, statement: SQL): Promise<AnyDoc[]> {
  const { handle, dialect } = await dbHandle(req);
  if (dialect === 'postgres') {
    const res = await handle.execute(statement);
    return (res?.rows ?? []) as AnyDoc[];
  }
  return (await handle.all(statement)) as AnyDoc[];
}

/** True when `ext_<slug>` exists. Read-only introspection on either dialect. */
export async function isDynamicTableProvisioned(req: PayloadRequest, slug: string): Promise<boolean> {
  const table = getDynamicTableName(slug);
  const { dialect, schemaName } = await dbHandle(req);
  const rows =
    dialect === 'postgres'
      ? await selectRows(req, sql`SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = ${schemaName} AND table_name = ${table}`)
      : await selectRows(req, sql`SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ${table}`);
  return rows.length > 0;
}

async function countDynamicRows(req: PayloadRequest, slug: string): Promise<number> {
  if (!(await isDynamicTableProvisioned(req, slug))) return 0;
  const { dialect, schemaName } = await dbHandle(req);
  const table = getDynamicTableName(slug);
  const target = dialect === 'postgres' ? sql.identifier(schemaName) : undefined;
  const statement = target
    ? sql`SELECT COUNT(*) AS n FROM ${target}.${sql.identifier(table)}`
    : sql`SELECT COUNT(*) AS n FROM ${sql.identifier(table)}`;
  const rows = await selectRows(req, statement);
  return Number(rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------
// Plugin directory boundary
// ---------------------------------------------------------------------------

function inspectPluginDir(pluginId: string): { exists: boolean; manifestId?: string } {
  const root = path.join(getCmsDataDir(), 'plugins');
  const dir = path.join(root, pluginId);
  if (path.dirname(dir) !== root) throw new APIError('Invalid plugin path.', 400, undefined, true);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch {
    return { exists: false };
  }
  if (stat.isSymbolicLink()) throw new APIError('Plugin directory must not be a symlink.', 403, undefined, true);
  if (!stat.isDirectory()) return { exists: false };
  const realRoot = fs.realpathSync(root);
  if (!fs.realpathSync(dir).startsWith(realRoot + path.sep)) throw new APIError('Plugin directory escapes the plugins root.', 403, undefined, true);
  const manifestPath = path.join(dir, 'manifest.json');
  let mstat: fs.Stats;
  try {
    mstat = fs.lstatSync(manifestPath);
  } catch {
    return { exists: true };
  }
  if (mstat.isSymbolicLink()) throw new APIError('Plugin manifest must not be a symlink.', 403, undefined, true);
  if (!mstat.isFile() || mstat.size > MAX_MANIFEST_BYTES) throw new APIError('Plugin manifest is invalid.', 400, undefined, true);
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { id?: unknown };
    return { exists: true, manifestId: typeof parsed.id === 'string' ? parsed.id : pluginId };
  } catch {
    return { exists: true, manifestId: pluginId };
  }
}

export function assertPluginBoundary(def: { slug: string; ownerKind?: string; ownerId?: string }): void {
  const collision = inspectPluginDir(def.slug);
  if (collision.exists) {
    const owner = collision.manifestId ?? def.slug;
    if (def.ownerKind !== 'plugin' || def.ownerId !== owner) {
      throw new APIError(`Slug "${def.slug}" is owned by the "${owner}" plugin.`, 409, undefined, true);
    }
  }
  if (def.ownerKind === 'plugin' && def.ownerId && def.ownerId !== def.slug) {
    inspectPluginDir(def.ownerId);
  }
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

function stripUndefined(data: AnyDoc): AnyDoc {
  for (const key of Object.keys(data)) if (data[key] === undefined) delete data[key];
  return data;
}

export const validateCustomSchemaBeforeValidateHook: CollectionBeforeValidateHook = ({ data, originalDoc, operation, req }) => {
  const incoming = stripUndefined({ ...(data ?? {}) });
  const merged: AnyDoc = operation === 'update' ? { ...(originalDoc ?? {}), ...incoming } : { ...incoming };
  const candidate: AnyDoc = {};
  for (const key of DEFINITION_KEYS) {
    const value = merged[key];
    if (value !== undefined && value !== null && value !== '') candidate[key] = value;
  }
  const parsed = CustomSchemaDefinitionSchema.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new APIError(`Invalid custom schema: ${detail}`, 400, parsed.error.issues, true);
  }
  assertPluginBoundary(parsed.data);
  const liveCollections = req?.payload?.collections as Record<string, unknown> | undefined;
  if (operation === 'create' && liveCollections && Object.hasOwn(liveCollections, parsed.data.slug)) {
    throw new APIError(`"${parsed.data.slug}" collides with an existing collection.`, 409, undefined, true);
  }
  const out: AnyDoc = { ...incoming };
  if (operation === 'create' || incoming.fields !== undefined) out.fields = parsed.data.fields;
  // Store the canonical locale codes (`en-us` becomes `en-US`).
  if (typeof incoming.defaultLocale === 'string' && incoming.defaultLocale !== '') out.defaultLocale = parsed.data.defaultLocale;
  if (Array.isArray(incoming.supportedLocales)) out.supportedLocales = parsed.data.supportedLocales;
  if (operation === 'create') {
    out.storageEngine = parsed.data.storageEngine;
    out.ownerKind = parsed.data.ownerKind;
    out.status = parsed.data.status;
  }
  return out;
};

export const enforceCustomSchemaBeforeChangeHook: CollectionBeforeChangeHook = async ({ data, originalDoc, operation, req }) => {
  const next = stripUndefined({ ...(data ?? {}) });
  if (operation === 'update' && originalDoc) {
    for (const key of IMMUTABLE_FIELDS) {
      if (key in next && (next[key] ?? null) !== (originalDoc[key] ?? null)) {
        throw new APIError(`"${key}" cannot be changed after creation.`, 409, undefined, true);
      }
    }
    const current = Number(originalDoc.schemaVersion ?? 0);
    next.schemaVersion = Math.max(current + 1, Number(next.schemaVersion ?? 0));
  } else {
    next.schemaVersion = 1;
  }
  const engine = (next.storageEngine ?? originalDoc?.storageEngine) as string | undefined;
  const status = (next.status ?? originalDoc?.status) as string | undefined;
  const slug = (next.slug ?? originalDoc?.slug) as string;
  if (engine === 'table' && status === 'published' && !(await isDynamicTableProvisioned(req, slug))) {
    throw new APIError(`Table schema "${slug}" cannot be published before ext_${slug} exists.`, 409, undefined, true);
  }
  return next;
};

export const enforceCustomSchemaBeforeDeleteHook: CollectionBeforeDeleteHook = async ({ id, req }) => {
  const doc = (await req.payload.findByID({ collection: CUSTOM_SCHEMAS_SLUG as never, id, overrideAccess: true, depth: 0, req })) as unknown as AnyDoc;
  if (!doc) return;
  if (doc.isSystem === true) throw new APIError('System schemas cannot be deleted.', 409, undefined, true);
  const slug = String(doc.slug);
  if ((req.payload.collections as Record<string, unknown>)['custom_entries']) {
    const { totalDocs } = await req.payload.count({
      collection: 'custom_entries' as never,
      where: { schemaSlug: { equals: slug } },
      overrideAccess: true,
      req,
    });
    if (totalDocs > 0) throw new APIError(`Schema "${slug}" still has entries.`, 409, undefined, true);
  }
  if (doc.storageEngine === 'table' && (await countDynamicRows(req, slug)) > 0) {
    throw new APIError(`Schema "${slug}" still has rows in ext_${slug}.`, 409, undefined, true);
  }
};

const actorOf = (req: PayloadRequest) => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined ? undefined : String(id);
};

export const purgeCustomSchemaAfterChangeHook: CollectionAfterChangeHook = ({ doc, req }) => {
  schedulePostCommitPurge({ req, mode: 'version_bump', paths: [], reason: 'custom_schema_changed', actorId: actorOf(req) });
  return doc;
};

export const purgeCustomSchemaAfterDeleteHook: CollectionAfterDeleteHook = ({ doc, req }) => {
  schedulePostCommitPurge({ req, mode: 'version_bump', paths: [], reason: 'custom_schema_deleted', actorId: actorOf(req) });
  return doc;
};

export const CustomSchemas: CollectionConfig = {
  slug: CUSTOM_SCHEMAS_SLUG,
  dbName: 'custom_schemas',
  timestamps: true,
  graphQL: false,
  admin: { useAsTitle: 'label', defaultColumns: ['label', 'slug', 'storageEngine', 'status', 'schemaVersion'] },
  access: {
    read: isEditorOrAdmin,
    create: canMutateCustomSchemas,
    update: canMutateCustomSchemas,
    delete: canMutateCustomSchemas,
  },
  hooks: {
    beforeValidate: [validateCustomSchemaBeforeValidateHook],
    beforeChange: [enforceCustomSchemaBeforeChangeHook],
    beforeDelete: [enforceCustomSchemaBeforeDeleteHook],
    afterChange: [purgeCustomSchemaAfterChangeHook],
    afterDelete: [purgeCustomSchemaAfterDeleteHook],
  },
  fields: [
    { name: 'slug', type: 'text', required: true, unique: true, index: true },
    { name: 'label', type: 'text', required: true },
    { name: 'singularLabel', type: 'text' },
    { name: 'description', type: 'textarea' },
    { name: 'storageEngine', type: 'text', required: true, defaultValue: 'jsonb', validate: validateStorageEngineField },
    {
      name: 'ownerKind',
      type: 'select',
      required: true,
      defaultValue: 'user',
      options: ['user', 'plugin', 'system'],
    },
    { name: 'ownerId', type: 'text', index: true },
    { name: 'fields', type: 'json', required: true },
    { name: 'rbacRules', type: 'json', required: true },
    { name: 'indexes', type: 'json' },
    { name: 'puckTemplateSlug', type: 'text' },
    { name: 'liveSlotTemplate', type: 'text' },
    { name: 'defaultLocale', type: 'text', validate: validateDefaultLocaleField },
    { name: 'supportedLocales', type: 'json', validate: validateSupportedLocalesField },
    { name: 'isSystem', type: 'checkbox', defaultValue: false },
    { name: 'schemaVersion', type: 'number', defaultValue: 1, min: 1, admin: { readOnly: true } },
    {
      name: 'status',
      type: 'select',
      required: true,
      defaultValue: 'draft',
      index: true,
      options: ['draft', 'published', 'archived'],
    },
  ],
};
