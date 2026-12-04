import type { Payload } from 'payload';
import { CustomSchemaRbacRulesSchema, RESERVED_COLLECTION_SLUGS, SQL_IDENTIFIER_REGEX } from '@sartham/sdk/schemas/customEntryContracts';
import { CUSTOM_SCHEMAS_SLUG } from '@/collections/CustomSchemas';
import { getDynamicTableName, qualifyTableName, quoteSqlIdentifier } from '@/lib/schemas/ddl';
import { executeRawSql, getActivePostgresSchema, getActiveSqlDialect } from '@/lib/schemas/migrationRunner';

/**
 * Resolves `<table>:<field>:<id>` LiveSlot keys for custom entries. A value is returned only when
 * the schema is published, `rbacRules.read` is `public`, the field has `liveSlotPublic === true`
 * and the entry is published. Everything else resolves to nothing.
 */

export const LIVE_SLOT_TABLE_REGEX = /^[a-z][a-z0-9_-]{0,62}$/;
export const LIVE_SLOT_FIELD_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/;
export const LIVE_SLOT_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
export const MAX_LIVE_SLOT_KEY_LENGTH = 256;
const NUMERIC_ID = /^[1-9]\d{0,14}$/;
const JSON_TYPES = new Set(['richText', 'checkboxGroup', 'tags', 'array', 'json']);

const COMMERCE_SCHEMA_SLUG = 'products';
const COMMERCE_ARGS_RE = /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2}){1,128}$/;
const COMMERCE_FORBIDDEN_ESCAPES_RE = /%(?:2E|2F|5C)/;
const COMMERCE_FIELDS: Readonly<Record<string, string>> = { commerce_price: 'price', commerce_stock: 'stock' };

export interface ParsedCommerceLiveSlotKey {
  key: string;
  field: 'price' | 'stock';
  arg: string;
}

/** `custom:commerce_price:<arg>` and `custom:commerce_stock:<arg>` (S3). Anything else is null. */
export function parseCommerceLiveSlotKey(key: unknown): ParsedCommerceLiveSlotKey | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_LIVE_SLOT_KEY_LENGTH) return null;
  const parts = key.split(':');
  if (parts.length !== 3 || parts[0] !== 'custom') return null;
  const field = COMMERCE_FIELDS[parts[1] ?? ''];
  const arg = parts[2] ?? '';
  if (!field || !Object.prototype.hasOwnProperty.call(COMMERCE_FIELDS, parts[1] ?? '')) return null;
  if (!COMMERCE_ARGS_RE.test(arg) || arg.includes('..') || COMMERCE_FORBIDDEN_ESCAPES_RE.test(arg)) return null;
  return { key, field: field as 'price' | 'stock', arg };
}

export interface ParsedCustomEntryLiveSlotKey {
  key: string;
  table: string;
  schemaSlug: string;
  storageEngine: 'jsonb' | 'table';
  field: string;
  id: string;
}

export function parseCustomEntryLiveSlotKey(key: unknown): ParsedCustomEntryLiveSlotKey | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_LIVE_SLOT_KEY_LENGTH) return null;
  const parts = key.split(':');
  if (parts.length !== 3) return null;
  const [table, field, id] = parts as [string, string, string];
  if (table === 'custom' || id === 'auth' || RESERVED_COLLECTION_SLUGS.includes(table)) return null;
  if (!LIVE_SLOT_TABLE_REGEX.test(table) || !LIVE_SLOT_FIELD_REGEX.test(field) || !LIVE_SLOT_ID_REGEX.test(id)) return null;
  if (table.startsWith('ext_')) {
    const schemaSlug = table.slice(4);
    if (!SQL_IDENTIFIER_REGEX.test(schemaSlug)) return null;
    return { key, table, schemaSlug, storageEngine: 'table', field, id };
  }
  return { key, table, schemaSlug: table, storageEngine: 'jsonb', field, id };
}

/** `{{live:<slug>:<field>:<id>}}` for `jsonb`, `{{live:ext_<slug>:<field>:<id>}}` for `table`. */
export function formatCustomLiveSlotToken(input: { schemaSlug: string; storageEngine: string; fieldName: string; entryId?: string }): string {
  const table = input.storageEngine === 'table' ? `ext_${input.schemaSlug}` : input.schemaSlug;
  return `{{live:${table}:${input.fieldName}:${input.entryId ?? 'id'}}}`;
}

interface SchemaRow {
  slug: string;
  storageEngine: string;
  status: string;
  rbacRules: unknown;
  fields: Array<{ name: string; type: string; liveSlotPublic?: boolean; hasMany?: boolean }>;
}

function decode(dialect: 'sqlite' | 'postgres', type: string | undefined, value: unknown, hasMany?: boolean): unknown {
  if (value === null || value === undefined) return value;
  if (type === 'boolean') return value === true || value === 1 || value === '1';
  if (type === 'number') return Number(value);
  if (dialect === 'sqlite' && typeof value === 'string' && (JSON_TYPES.has(type ?? '') || (hasMany && (type === 'relationship' || type === 'upload')))) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

/** Batch resolution. Unknown, private or unpublished keys are simply absent from the result. */
export async function resolveCustomEntryLiveSlots(payload: Payload, keys: readonly string[]): Promise<Record<string, unknown>> {
  const parsed = keys.map(parseCustomEntryLiveSlotKey).filter((k): k is ParsedCustomEntryLiveSlotKey => k !== null);
  const commerce = keys.map(parseCommerceLiveSlotKey).filter((k): k is ParsedCommerceLiveSlotKey => k !== null);
  const values: Record<string, unknown> = {};
  if (parsed.length === 0 && commerce.length === 0) return values;
  const slugs = [...new Set([...parsed.map((p) => p.schemaSlug), ...(commerce.length > 0 ? [COMMERCE_SCHEMA_SLUG] : [])])];
  const found = await payload.find({
    collection: CUSTOM_SCHEMAS_SLUG as never,
    where: { and: [{ slug: { in: slugs } }, { status: { equals: 'published' } }] },
    overrideAccess: true,
    depth: 0,
    limit: slugs.length,
    pagination: false,
  });
  const schemas = new Map<string, SchemaRow>();
  for (const doc of found.docs as unknown as SchemaRow[]) {
    const rules = CustomSchemaRbacRulesSchema.safeParse(doc.rbacRules);
    if (!rules.success || rules.data.read !== 'public') continue;
    schemas.set(doc.slug, doc);
  }
  const dialect = getActiveSqlDialect(payload);

  const groups = new Map<string, ParsedCustomEntryLiveSlotKey[]>();
  for (const p of parsed) {
    const schema = schemas.get(p.schemaSlug);
    if (!schema || schema.storageEngine !== p.storageEngine) continue;
    const field = schema.fields.find((f) => f.name === p.field);
    if (!field || field.liveSlotPublic !== true) continue;
    const group = groups.get(p.table) ?? [];
    group.push(p);
    groups.set(p.table, group);
  }

  for (const [, group] of groups) {
    const schema = schemas.get(group[0]!.schemaSlug) as SchemaRow;
    const ids = [...new Set(group.map((g) => g.id).filter((id) => NUMERIC_ID.test(id)))].map(Number);
    const slugTokens = [...new Set(group.map((g) => g.id))];
    const idClause = ids.length > 0 ? `"id" IN (${placeholders(ids.length)}) OR ` : '';
    try {
      let rows: Array<Record<string, unknown>>;
      if (schema.storageEngine === 'table') {
        const columns = [...new Set(group.map((g) => g.field))];
        for (const c of columns) if (!SQL_IDENTIFIER_REGEX.test(c)) throw new Error('Unsafe column.');
        const table = qualifyTableName(getDynamicTableName(schema.slug), dialect, getActivePostgresSchema(payload));
        const res = await executeRawSql(
          payload,
          `SELECT "id", "slug", ${columns.map(quoteSqlIdentifier).join(', ')} FROM ${table} WHERE "status" = 'published' AND (${idClause}"slug" IN (${placeholders(slugTokens.length)}))`,
          [...ids, ...slugTokens],
        );
        rows = res.rows;
      } else {
        const res = await executeRawSql(
          payload,
          `SELECT "id", "slug", "data" FROM "custom_entries" WHERE "schema_slug" = ? AND "status" = 'published' AND (${idClause}"slug" IN (${placeholders(slugTokens.length)}))`,
          [schema.slug, ...ids, ...slugTokens],
        );
        rows = res.rows.map((r) => {
          const data = typeof r.data === 'string' ? (JSON.parse(r.data) as Record<string, unknown>) : ((r.data ?? {}) as Record<string, unknown>);
          return { ...data, id: r.id, slug: r.slug };
        });
      }
      for (const g of group) {
        const row = rows.find((r) => String(r.id) === g.id) ?? rows.find((r) => r.slug === g.id);
        if (!row || !(g.field in row)) continue;
        const field = schema.fields.find((f) => f.name === g.field);
        const value = schema.storageEngine === 'table' ? decode(dialect, field?.type, row[g.field], field?.hasMany) : row[g.field];
        if (value !== undefined) values[g.key] = value;
      }
    } catch {
      // A failing read leaks nothing; the slots stay empty.
    }
  }
  if (commerce.length > 0) await resolveCommerceKeys(payload, dialect, schemas.get(COMMERCE_SCHEMA_SLUG), commerce, values);
  return values;
}

/**
 * Built-in `custom:commerce_*` resolver over the `products` schema. Same gates as the generic path
 * (published, public read, `liveSlotPublic` field, published entry) plus `catalog_status = 'active'`
 * when the schema has that field. The lookup matches `sku`, id or slug; `sku` is never returned.
 */
async function resolveCommerceKeys(
  payload: Payload,
  dialect: 'sqlite' | 'postgres',
  schema: SchemaRow | undefined,
  keys: readonly ParsedCommerceLiveSlotKey[],
  values: Record<string, unknown>,
): Promise<void> {
  if (!schema) return;
  const hasSku = schema.fields.some((f) => f.name === 'sku');
  const hasStatus = schema.fields.some((f) => f.name === 'catalog_status');
  for (const k of keys) {
    const field = schema.fields.find((f) => f.name === k.field);
    if (!field || field.liveSlotPublic !== true) continue;
    try {
      const numeric = NUMERIC_ID.test(k.arg);
      const idClause = numeric ? '"id" = ? OR ' : '';
      const idParams = numeric ? [Number(k.arg)] : [];
      let rows: Array<Record<string, unknown>>;
      if (schema.storageEngine === 'table') {
        const table = qualifyTableName(getDynamicTableName(schema.slug), dialect, getActivePostgresSchema(payload));
        const skuClause = hasSku ? '"sku" = ? OR ' : '';
        const res = await executeRawSql(
          payload,
          `SELECT "id", "slug", ${hasSku ? '"sku", ' : ''}${quoteSqlIdentifier(k.field)} FROM ${table} WHERE "status" = 'published'${hasStatus ? ' AND "catalog_status" = \'active\'' : ''} AND (${skuClause}${idClause}"slug" = ?) LIMIT 20`,
          [...(hasSku ? [k.arg] : []), ...idParams, k.arg],
        );
        rows = res.rows;
      } else {
        const skuClause = hasSku ? (dialect === 'postgres' ? '"data"->>\'sku\' = ? OR ' : "json_extract(\"data\", '$.sku') = ? OR ") : '';
        const res = await executeRawSql(
          payload,
          `SELECT "id", "slug", "data" FROM "custom_entries" WHERE "schema_slug" = ? AND "status" = 'published' AND (${skuClause}${idClause}"slug" = ?) LIMIT 20`,
          [schema.slug, ...(hasSku ? [k.arg] : []), ...idParams, k.arg],
        );
        rows = res.rows
          .map((r): Record<string, unknown> => {
            const data = typeof r.data === 'string' ? (JSON.parse(r.data) as Record<string, unknown>) : ((r.data ?? {}) as Record<string, unknown>);
            return { ...data, id: r.id, slug: r.slug };
          })
          .filter((r) => !hasStatus || r.catalog_status === 'active');
      }
      const row = (hasSku ? rows.find((r) => r.sku === k.arg) : undefined) ?? rows.find((r) => String(r.id) === k.arg) ?? rows.find((r) => r.slug === k.arg);
      if (!row) continue;
      const value = schema.storageEngine === 'table' ? decode(dialect, field.type, row[k.field], field.hasMany) : row[k.field];
      if (value !== undefined && value !== null) values[k.key] = value;
    } catch {
      // A failing read leaks nothing; the slot stays empty.
    }
  }
}
