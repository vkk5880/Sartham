import type { Payload, PayloadRequest } from 'payload';
import {
  LocaleCodeSchema,
  STORAGE_ENGINE_ID_REGEX,
  resolveSchemaLocaleConfig,
  type CustomFieldDefinition,
  type ResolvedSchemaLocaleConfig,
} from '@sartham/sdk/schemas/customEntryContracts';
import { formatCustomEntryUniqueKey } from '@/collections/CustomEntryUniqueKeys';
import {
  LOCALE_TRANSLATIONS_COLUMN,
  getDynamicTableName,
  mapFieldToSqlType,
  qualifyTableName,
  quoteSqlIdentifier,
  schemaHasLocalizedFields,
} from '@/lib/schemas/ddl';
import {
  archiveSchemaTableStorage,
  executeRawSql,
  getActivePostgresSchema,
  getActiveSqlDialect,
  provisionSchemaStorage,
  type RawSqlOptions,
} from '@/lib/schemas/migrationRunner';

/**
 * Open registry of storage engines. `jsonb` stores entries in `custom_entries` with zero DDL.
 * `table` stores them in `ext_<slug>` with real columns and database unique constraints.
 */

export class UnregisteredStorageEngineError extends Error {
  readonly status = 400;
  constructor(engine: string) {
    super(`Storage engine "${engine}" is not registered.`);
    this.name = 'UnregisteredStorageEngineError';
  }
}

export class StorageConflictError extends Error {
  readonly status = 409;
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
    this.name = 'StorageConflictError';
  }
}

export interface StoredCustomSchema {
  id: string | number;
  slug: string;
  label?: string;
  singularLabel?: string | null;
  description?: string | null;
  storageEngine: string;
  ownerKind?: string;
  ownerId?: string | null;
  fields: CustomFieldDefinition[];
  rbacRules?: unknown;
  indexes?: { fields: string[]; unique?: boolean }[] | null;
  status: string;
  schemaVersion: number;
  puckTemplateSlug?: string | null;
  liveSlotTemplate?: string | null;
  updatedAt?: string;
  defaultLocale?: string | null;
  supportedLocales?: string[] | null;
}

/** `{ [locale]: { [localizedField]: value } }`. Only non-default locales are stored (design S6). */
export type EntryTranslations = Record<string, Record<string, unknown>>;

export function resolveStoredSchemaLocales(schema: Pick<StoredCustomSchema, 'defaultLocale' | 'supportedLocales'>): ResolvedSchemaLocaleConfig {
  return resolveSchemaLocaleConfig({ defaultLocale: schema.defaultLocale ?? undefined, supportedLocales: schema.supportedLocales ?? undefined });
}

export interface StorageContext {
  payload: Payload;
  req?: PayloadRequest;
  txClient?: unknown;
}

export type EntryOperator = 'equals' | 'greater_than' | 'less_than' | 'contains';
export interface EntryPredicate {
  field: string;
  op: EntryOperator;
  value: string | number | boolean | null;
}
export interface EntrySort {
  field: string;
  direction: 'asc' | 'desc';
}
export interface EntryListQuery {
  where: EntryPredicate[];
  sort: EntrySort[];
  limit: number;
  page: number;
  /** Predicates and sorts on localized fields evaluate the effective value of this locale. */
  locale?: { code: string; fallback: boolean };
}
export interface CustomEntry {
  id: string | number;
  schemaSlug: string;
  slug: string;
  status: string;
  data: Record<string, unknown>;
  /** Non-default locale values of localized fields. Absent when there are none. */
  translations?: EntryTranslations;
  createdAt: string;
  updatedAt: string;
}
export interface EntryListResult {
  docs: CustomEntry[];
  totalDocs: number;
  page: number;
  limit: number;
  totalPages: number;
}
export interface EntryWrite {
  slug: string;
  status: string;
  data: Record<string, unknown>;
  /** Full replacement of the stored translations. `undefined` keeps them, `null` clears them. */
  translations?: EntryTranslations | null;
}

export interface StorageEngineDriver {
  readonly id: string;
  readonly requiresDdl: boolean;
  provision(ctx: StorageContext, schema: StoredCustomSchema): Promise<string[]>;
  evolve(ctx: StorageContext, previous: StoredCustomSchema, next: StoredCustomSchema): Promise<string[]>;
  archive(ctx: StorageContext, schema: StoredCustomSchema): Promise<string[]>;
  listEntries(ctx: StorageContext, schema: StoredCustomSchema, query: EntryListQuery): Promise<EntryListResult>;
  getEntry(ctx: StorageContext, schema: StoredCustomSchema, target: { by: 'id' | 'slug'; value: string }): Promise<CustomEntry | null>;
  createEntry(ctx: StorageContext, schema: StoredCustomSchema, input: EntryWrite): Promise<CustomEntry>;
  updateEntry(ctx: StorageContext, schema: StoredCustomSchema, id: string | number, input: EntryWrite): Promise<CustomEntry>;
  deleteEntry(ctx: StorageContext, schema: StoredCustomSchema, id: string | number): Promise<CustomEntry | null>;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** True for SQLite, PostgreSQL and Payload unique-constraint failures, anywhere in the cause chain. */
export function isUniqueConstraintError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current && depth < 8; depth++) {
    const e = current as { code?: unknown; message?: unknown; data?: { errors?: { message?: string }[] }; cause?: unknown };
    if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || e.code === '23505') return true;
    if (typeof e.message === 'string' && /UNIQUE constraint failed|duplicate key value|unique constraint/i.test(e.message)) return true;
    if (e.data?.errors?.some((x) => /unique/i.test(String(x?.message ?? '')))) return true;
    current = e.cause;
  }
  return false;
}

/** Escapes `\`, `%` and `_` for `LIKE ... ESCAPE '\'`. */
export function escapeSqlLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

const SYSTEM_COLUMNS: Record<string, string> = { id: 'id', slug: 'slug', status: 'status', createdAt: 'created_at', updatedAt: 'updated_at' };
const JSON_TYPES = new Set(['richText', 'checkboxGroup', 'tags', 'array', 'json']);
const nowIso = () => new Date().toISOString();

function fieldOf(schema: StoredCustomSchema, name: string): CustomFieldDefinition | undefined {
  return schema.fields.find((f) => f.name === name);
}

function sqlOptions(ctx: StorageContext): RawSqlOptions {
  return { req: ctx.req, txClient: ctx.txClient };
}

const asIso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v ?? ''));

function numericId(value: string | number): number | null {
  const n = typeof value === 'number' ? value : /^\d{1,15}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------------------
// jsonb driver: custom_entries + custom_entry_unique_keys
// ---------------------------------------------------------------------------

function parseJson(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

/** Keeps only plain per-locale maps. An empty result is `undefined` so V1 entries carry no `translations`. */
function readTranslations(value: unknown): EntryTranslations | undefined {
  const parsed = parseJson(value);
  const out: EntryTranslations = {};
  for (const [locale, values] of Object.entries(parsed)) {
    if (values && typeof values === 'object' && !Array.isArray(values) && Object.keys(values).length > 0) out[locale] = values as Record<string, unknown>;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const serializeTranslations = (translations: EntryTranslations | null | undefined): string | null =>
  translations && Object.keys(translations).length > 0 ? JSON.stringify(translations) : null;

type FieldExpr = (field: CustomFieldDefinition | undefined, name: string) => { expr: string; params: unknown[] };

/**
 * Effective-value wrapper for a localized field of a non-default locale. `translated` reads the per-locale value, `base`
 * reads the default-locale value. Locale and field name travel as one bound path parameter, never as SQL text.
 */
function withLocale(schema: StoredCustomSchema, locale: EntryListQuery['locale'], base: FieldExpr, translated: (dialect: 'sqlite' | 'postgres', field: CustomFieldDefinition, path: string) => { expr: string; params: unknown[] }, dialect: 'sqlite' | 'postgres'): FieldExpr {
  const parsed = locale ? LocaleCodeSchema.safeParse(locale.code) : null;
  if (!locale || !parsed?.success || parsed.data === resolveStoredSchemaLocales(schema).defaultLocale) return base;
  return (field, name) => {
    const plain = base(field, name);
    if (!field || field.localized !== true || SYSTEM_COLUMNS[name] || !fieldOf(schema, name)) return plain;
    const path = dialect === 'sqlite' ? `$."${parsed.data}"."${name}"` : `{"${parsed.data}","${name}"}`;
    const tr = translated(dialect, field, path);
    if (!locale.fallback) return tr;
    return { expr: `COALESCE(${tr.expr}, ${plain.expr})`, params: [...tr.params, ...plain.params] };
  };
}

/** `column #>> ?::text[]` as text, optionally cast. The path is a bound parameter. */
const pgText = (column: string, cast: string) => (cast ? `((${column} #>> ?::text[])${cast})` : `(${column} #>> ?::text[])`);

function pgCast(field: CustomFieldDefinition, numeric: string): string {
  if (field.type === 'number') return `::${numeric}`;
  if (field.type === 'boolean') return '::boolean';
  return '';
}

function jsonbRow(row: Record<string, unknown>): CustomEntry {
  return {
    id: row.id as number,
    schemaSlug: String(row.schema_slug ?? row.schemaSlug),
    slug: String(row.slug),
    status: String(row.status),
    data: parseJson(row.data),
    ...translationsOf(row.translations),
    createdAt: asIso(row.created_at ?? row.createdAt),
    updatedAt: asIso(row.updated_at ?? row.updatedAt),
  };
}

const translationsOf = (value: unknown): { translations?: EntryTranslations } => {
  const translations = readTranslations(value);
  return translations ? { translations } : {};
};

function jsonbFieldExpr(dialect: 'sqlite' | 'postgres', field: CustomFieldDefinition | undefined, name: string): { expr: string; params: unknown[] } {
  if (SYSTEM_COLUMNS[name]) return { expr: `"${SYSTEM_COLUMNS[name]}"`, params: [] };
  if (dialect === 'sqlite') return { expr: 'json_extract("data", ?)', params: [`$.${name}`] };
  if (field?.type === 'number') return { expr: `(("data"->>?)::numeric)`, params: [name] };
  if (field?.type === 'boolean') return { expr: `(("data"->>?)::boolean)`, params: [name] };
  return { expr: `("data"->>?)`, params: [name] };
}

function bindValue(dialect: 'sqlite' | 'postgres', field: CustomFieldDefinition | undefined, value: unknown): unknown {
  if (typeof value === 'boolean' && dialect === 'sqlite') return value ? 1 : 0;
  if (field?.type === 'number' && typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  if (field?.type === 'boolean' && typeof value === 'string') return dialect === 'sqlite' ? (value === 'true' ? 1 : 0) : value === 'true';
  return value;
}

interface Compiled {
  clause: string;
  params: unknown[];
}

function compileWhere(
  dialect: 'sqlite' | 'postgres',
  schema: StoredCustomSchema,
  where: readonly EntryPredicate[],
  expr: (field: CustomFieldDefinition | undefined, name: string) => { expr: string; params: unknown[] },
): Compiled {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const p of where) {
    const field = fieldOf(schema, p.field);
    const target = expr(field, p.field);
    params.push(...target.params);
    if (p.op === 'contains') {
      const text = dialect === 'postgres' && !SYSTEM_COLUMNS[p.field] && (field?.type === 'number' || field?.type === 'boolean') ? `CAST(${target.expr} AS TEXT)` : target.expr;
      parts.push(`${text} LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeSqlLikePattern(String(p.value ?? ''))}%`);
      continue;
    }
    if (p.field === 'id') {
      const id = numericId(String(p.value));
      parts.push(id === null ? '1 = 0' : `${target.expr} ${p.op === 'equals' ? '=' : p.op === 'greater_than' ? '>' : '<'} ?`);
      if (id !== null) params.push(id);
      continue;
    }
    if (p.value === null && p.op === 'equals') {
      parts.push(`${target.expr} IS NULL`);
      continue;
    }
    parts.push(`${target.expr} ${p.op === 'equals' ? '=' : p.op === 'greater_than' ? '>' : '<'} ?`);
    params.push(bindValue(dialect, field, p.value));
  }
  return { clause: parts.length > 0 ? parts.join(' AND ') : '1 = 1', params };
}

function compileOrder(schema: StoredCustomSchema, sort: readonly EntrySort[], expr: (field: CustomFieldDefinition | undefined, name: string) => { expr: string; params: unknown[] }): Compiled {
  const parts: string[] = [];
  const params: unknown[] = [];
  for (const s of sort) {
    if (s.field === 'id') continue;
    const target = expr(fieldOf(schema, s.field), s.field);
    params.push(...target.params);
    parts.push(`${target.expr} ${s.direction === 'desc' ? 'DESC' : 'ASC'}`);
  }
  const idDir = sort.find((s) => s.field === 'id')?.direction === 'desc' ? 'DESC' : 'ASC';
  parts.push(`"id" ${idDir}`);
  return { clause: parts.join(', '), params };
}

const ENTRY_COLUMNS = '"id", "schema_slug", "slug", "status", "data", "translations", "created_at", "updated_at"';

async function inTransaction<T>(ctx: StorageContext, fn: (req: PayloadRequest) => Promise<T>): Promise<T> {
  const existing = ctx.req?.transactionID;
  if (existing !== undefined && existing !== null) return fn(ctx.req as PayloadRequest);
  const db = ctx.payload.db;
  const txId = await db.beginTransaction();
  const req = { ...(ctx.req ?? {}), payload: ctx.payload, transactionID: txId ?? undefined, context: { ...(ctx.req?.context ?? {}) } } as unknown as PayloadRequest;
  try {
    const result = await fn(req);
    if (txId !== null && txId !== undefined) await db.commitTransaction(txId);
    return result;
  } catch (error) {
    if (txId !== null && txId !== undefined) await db.rollbackTransaction(txId).catch(() => undefined);
    throw error;
  }
}

const executorContext = (req: PayloadRequest) => ({ ...(req.context ?? {}), viaExtExecutor: true, skipPurge: true });

interface UniqueKeyInput {
  fieldName: string;
  value: unknown;
  locale?: string;
}

/**
 * Ledger rows of one entry. Non-localized unique fields use the shared `*` marker. A localized unique field gets one row per
 * locale that has a value: the default locale from `data`, every other locale from `translations`.
 * `scope: 'localized'` is for the table engine, whose database index already covers non-localized unique fields.
 */
function uniqueKeyInputs(schema: StoredCustomSchema, data: Record<string, unknown>, translations: EntryTranslations | undefined, scope: 'all' | 'localized'): UniqueKeyInput[] {
  const out: UniqueKeyInput[] = [];
  const { defaultLocale } = resolveStoredSchemaLocales(schema);
  for (const field of schema.fields) {
    if (!field.validation?.unique) continue;
    if (field.localized === true) {
      out.push({ fieldName: field.name, value: data[field.name], locale: defaultLocale });
      for (const [locale, values] of Object.entries(translations ?? {})) out.push({ fieldName: field.name, value: values[field.name], locale });
    } else if (scope === 'all') {
      out.push({ fieldName: field.name, value: data[field.name] });
    }
  }
  return out.filter((k) => k.value !== undefined && k.value !== null && k.value !== '');
}

async function writeUniqueKeys(
  payload: Payload,
  req: PayloadRequest,
  schema: StoredCustomSchema,
  entryId: string | number,
  data: Record<string, unknown>,
  translations?: EntryTranslations,
  scope: 'all' | 'localized' = 'all',
): Promise<void> {
  await payload.delete({
    collection: 'custom_entry_unique_keys' as never,
    where: { and: [{ schemaSlug: { equals: schema.slug } }, { entryId: { equals: String(entryId) } }] },
    overrideAccess: true,
    req,
    context: executorContext(req),
  });
  for (const key of uniqueKeyInputs(schema, data, translations, scope)) {
    try {
      await payload.create({
        collection: 'custom_entry_unique_keys' as never,
        data: { ...formatCustomEntryUniqueKey({ schemaSlug: schema.slug, fieldName: key.fieldName, value: key.value, locale: key.locale }), entryId: String(entryId) } as never,
        overrideAccess: true,
        req,
        context: executorContext(req),
      });
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new StorageConflictError(`Another entry already uses this ${key.fieldName}.`, key.fieldName);
      throw error;
    }
  }
}

async function payloadWrite<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUniqueConstraintError(error)) throw new StorageConflictError('Another entry already uses this slug.', 'slug');
    throw error;
  }
}

export const jsonbStorageEngineDriver: StorageEngineDriver = {
  id: 'jsonb',
  requiresDdl: false,
  provision: async () => [],
  evolve: async () => [],
  archive: async () => [],

  async listEntries(ctx, schema, query) {
    const dialect = getActiveSqlDialect(ctx.payload);
    const expr = withLocale(
      schema,
      query.locale,
      (f, n) => jsonbFieldExpr(dialect, f, n),
      (d, f, path) =>
        d === 'sqlite'
          ? { expr: `json_extract("translations", ?)`, params: [path] }
          : { expr: pgText('"translations"', pgCast(f, 'numeric')), params: [path] },
      dialect,
    );
    const where = compileWhere(dialect, schema, query.where, expr);
    const order = compileOrder(schema, query.sort, expr);
    const base = `FROM "custom_entries" WHERE "schema_slug" = ? AND ${where.clause}`;
    const count = await executeRawSql(ctx.payload, `SELECT COUNT(*) AS n ${base}`, [schema.slug, ...where.params], sqlOptions(ctx));
    const rows = await executeRawSql(
      ctx.payload,
      `SELECT ${ENTRY_COLUMNS} ${base} ORDER BY ${order.clause} LIMIT ? OFFSET ?`,
      [schema.slug, ...where.params, ...order.params, query.limit, (query.page - 1) * query.limit],
      sqlOptions(ctx),
    );
    const totalDocs = Number(count.rows[0]?.n ?? 0);
    return { docs: rows.rows.map(jsonbRow), totalDocs, page: query.page, limit: query.limit, totalPages: Math.ceil(totalDocs / query.limit) };
  },

  async getEntry(ctx, schema, target) {
    if (target.by === 'id') {
      const id = numericId(target.value);
      if (id === null) return null;
      const res = await executeRawSql(ctx.payload, `SELECT ${ENTRY_COLUMNS} FROM "custom_entries" WHERE "schema_slug" = ? AND "id" = ?`, [schema.slug, id], sqlOptions(ctx));
      return res.rows[0] ? jsonbRow(res.rows[0]) : null;
    }
    const res = await executeRawSql(ctx.payload, `SELECT ${ENTRY_COLUMNS} FROM "custom_entries" WHERE "schema_slug" = ? AND "slug" = ?`, [schema.slug, target.value], sqlOptions(ctx));
    return res.rows[0] ? jsonbRow(res.rows[0]) : null;
  },

  async createEntry(ctx, schema, input) {
    return inTransaction(ctx, async (req) => {
      const doc = await payloadWrite(() =>
        ctx.payload.create({
          collection: 'custom_entries' as never,
          data: { schemaSlug: schema.slug, slug: input.slug, status: input.status, data: input.data, ...(input.translations ? { translations: input.translations } : {}) } as never,
          overrideAccess: true,
          req,
          context: executorContext(req),
        }),
      );
      const entry = doc as unknown as Record<string, unknown>;
      await writeUniqueKeys(ctx.payload, req, schema, entry.id as number, input.data, input.translations ?? undefined);
      return jsonbRow(entry);
    });
  },

  async updateEntry(ctx, schema, id, input) {
    return inTransaction(ctx, async (req) => {
      const doc = await payloadWrite(() =>
        ctx.payload.update({
          collection: 'custom_entries' as never,
          id,
          data: { slug: input.slug, status: input.status, data: input.data, ...(input.translations !== undefined ? { translations: input.translations } : {}) } as never,
          overrideAccess: true,
          req,
          context: executorContext(req),
        }),
      );
      const saved = jsonbRow(doc as unknown as Record<string, unknown>);
      await writeUniqueKeys(ctx.payload, req, schema, id, input.data, saved.translations);
      return saved;
    });
  },

  async deleteEntry(ctx, schema, id) {
    return inTransaction(ctx, async (req) => {
      const existing = await jsonbStorageEngineDriver.getEntry({ ...ctx, req }, schema, { by: 'id', value: String(id) });
      if (!existing) return null;
      await ctx.payload.delete({
        collection: 'custom_entry_unique_keys' as never,
        where: { and: [{ schemaSlug: { equals: schema.slug } }, { entryId: { equals: String(id) } }] },
        overrideAccess: true,
        req,
        context: executorContext(req),
      });
      await ctx.payload.delete({ collection: 'custom_entries' as never, id, overrideAccess: true, req, context: executorContext(req) });
      return existing;
    });
  },
};

// ---------------------------------------------------------------------------
// table driver: ext_<slug>
// ---------------------------------------------------------------------------

function encodeColumn(dialect: 'sqlite' | 'postgres', field: CustomFieldDefinition, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (field.type === 'boolean') return dialect === 'sqlite' ? (value ? 1 : 0) : Boolean(value);
  if (mapFieldToSqlType(field, dialect) === 'JSONB' || (dialect === 'sqlite' && (JSON_TYPES.has(field.type) || field.type.startsWith('ext:') || (field.hasMany && (field.type === 'relationship' || field.type === 'upload'))))) {
    return JSON.stringify(value);
  }
  if (field.type === 'relationship' || field.type === 'upload') return String(value);
  return value;
}

function decodeColumn(dialect: 'sqlite' | 'postgres', field: CustomFieldDefinition, value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (field.type === 'boolean') return value === true || value === 1 || value === '1' || value === 't';
  if (field.type === 'number') return Number(value);
  if (field.type === 'date' && value instanceof Date) return value.toISOString();
  const jsonish = JSON_TYPES.has(field.type) || field.type.startsWith('ext:') || (field.hasMany && (field.type === 'relationship' || field.type === 'upload'));
  if (jsonish && typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value;
}

function tableRow(dialect: 'sqlite' | 'postgres', schema: StoredCustomSchema, row: Record<string, unknown>): CustomEntry {
  const data: Record<string, unknown> = {};
  for (const field of schema.fields) if (field.name in row) data[field.name] = decodeColumn(dialect, field, row[field.name]);
  return {
    id: Number(row.id),
    schemaSlug: schema.slug,
    slug: String(row.slug),
    status: String(row.status),
    data,
    ...translationsOf(row[LOCALE_TRANSLATIONS_COLUMN]),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

const hasLocalizedUnique = (schema: StoredCustomSchema) => schema.fields.some((f) => f.localized === true && f.validation?.unique);

async function deleteLedgerRows(ctx: StorageContext, req: PayloadRequest, schema: StoredCustomSchema, id: string | number): Promise<void> {
  await ctx.payload.delete({
    collection: 'custom_entry_unique_keys' as never,
    where: { and: [{ schemaSlug: { equals: schema.slug } }, { entryId: { equals: String(id) } }] },
    overrideAccess: true,
    req,
    context: executorContext(req),
  });
}

function tableName(ctx: StorageContext, slug: string): string {
  return qualifyTableName(getDynamicTableName(slug), getActiveSqlDialect(ctx.payload), getActivePostgresSchema(ctx.payload));
}

async function tableWrite<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const match = /(?:UNIQUE constraint failed: [^.]+\.|Key \()"?([a-z0-9_]+)/i.exec(String((error as Error).message));
      throw new StorageConflictError('An entry with the same unique value already exists.', match?.[1]);
    }
    throw error;
  }
}

function assertNoDestructiveChange(previous: StoredCustomSchema, next: StoredCustomSchema, dialect: 'sqlite' | 'postgres'): void {
  for (const field of next.fields) {
    const old = fieldOf(previous, field.name);
    if (old && (old.type !== field.type || mapFieldToSqlType(old, dialect) !== mapFieldToSqlType(field, dialect))) {
      throw new StorageConflictError(`Changing the type of "${field.name}" would rewrite existing data.`, field.name);
    }
  }
}

export const tableStorageEngineDriver: StorageEngineDriver = {
  id: 'table',
  requiresDdl: true,
  async provision(ctx, schema) {
    return (await provisionSchemaStorage(ctx.payload, { slug: schema.slug, fields: schema.fields, indexes: schema.indexes ?? undefined }, sqlOptions(ctx))).statements;
  },
  async evolve(ctx, previous, next) {
    assertNoDestructiveChange(previous, next, getActiveSqlDialect(ctx.payload));
    return (await provisionSchemaStorage(ctx.payload, { slug: next.slug, fields: next.fields, indexes: next.indexes ?? undefined }, sqlOptions(ctx))).statements;
  },
  async archive(ctx, schema) {
    return (await archiveSchemaTableStorage(ctx.payload, schema.slug, sqlOptions(ctx))).statements;
  },

  async listEntries(ctx, schema, query) {
    const dialect = getActiveSqlDialect(ctx.payload);
    const expr = withLocale(
      schema,
      query.locale,
      (_f, name) => ({ expr: quoteSqlIdentifier(SYSTEM_COLUMNS[name] ?? name), params: [] }),
      (d, f, path) => {
        const column = `"${LOCALE_TRANSLATIONS_COLUMN}"`;
        if (d === 'sqlite') return { expr: `json_extract(${column}, ?)`, params: [path] };
        if (mapFieldToSqlType(f, d) === 'JSONB') return { expr: `(${column} #> ?::text[])`, params: [path] };
        return { expr: pgText(column, f.type === 'date' ? '::timestamptz' : pgCast(f, 'double precision')), params: [path] };
      },
      dialect,
    );
    const where = compileWhere(dialect, schema, query.where, expr);
    const order = compileOrder(schema, query.sort, expr);
    const table = tableName(ctx, schema.slug);
    const count = await executeRawSql(ctx.payload, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where.clause}`, where.params, sqlOptions(ctx));
    const rows = await executeRawSql(
      ctx.payload,
      `SELECT * FROM ${table} WHERE ${where.clause} ORDER BY ${order.clause} LIMIT ? OFFSET ?`,
      [...where.params, ...order.params, query.limit, (query.page - 1) * query.limit],
      sqlOptions(ctx),
    );
    const totalDocs = Number(count.rows[0]?.n ?? 0);
    return { docs: rows.rows.map((r) => tableRow(dialect, schema, r)), totalDocs, page: query.page, limit: query.limit, totalPages: Math.ceil(totalDocs / query.limit) };
  },

  async getEntry(ctx, schema, target) {
    const dialect = getActiveSqlDialect(ctx.payload);
    const table = tableName(ctx, schema.slug);
    if (target.by === 'id') {
      const id = numericId(target.value);
      if (id === null) return null;
      const res = await executeRawSql(ctx.payload, `SELECT * FROM ${table} WHERE "id" = ?`, [id], sqlOptions(ctx));
      return res.rows[0] ? tableRow(dialect, schema, res.rows[0]) : null;
    }
    const res = await executeRawSql(ctx.payload, `SELECT * FROM ${table} WHERE "slug" = ?`, [target.value], sqlOptions(ctx));
    return res.rows[0] ? tableRow(dialect, schema, res.rows[0]) : null;
  },

  async createEntry(ctx, schema, input) {
    if (!hasLocalizedUnique(schema)) return tableCreate(ctx, schema, input);
    return inTransaction(ctx, async (req) => {
      const entry = await tableCreate({ ...ctx, req }, schema, input);
      await writeUniqueKeys(ctx.payload, req, schema, entry.id, entry.data, entry.translations, 'localized');
      return entry;
    });
  },

  async updateEntry(ctx, schema, id, input) {
    if (!hasLocalizedUnique(schema)) return tableUpdate(ctx, schema, id, input);
    return inTransaction(ctx, async (req) => {
      const entry = await tableUpdate({ ...ctx, req }, schema, id, input);
      await writeUniqueKeys(ctx.payload, req, schema, entry.id, entry.data, entry.translations, 'localized');
      return entry;
    });
  },

  async deleteEntry(ctx, schema, id) {
    if (!hasLocalizedUnique(schema)) return tableDelete(ctx, schema, id);
    return inTransaction(ctx, async (req) => {
      const removed = await tableDelete({ ...ctx, req }, schema, id);
      if (removed) await deleteLedgerRows(ctx, req, schema, id);
      return removed;
    });
  },
};

async function tableCreate(ctx: StorageContext, schema: StoredCustomSchema, input: EntryWrite): Promise<CustomEntry> {
  const dialect = getActiveSqlDialect(ctx.payload);
  const now = nowIso();
  const columns = ['slug', 'status', 'created_at', 'updated_at'];
  const values: unknown[] = [input.slug, input.status, now, now];
  for (const field of schema.fields) {
    if (!(field.name in input.data)) continue;
    columns.push(field.name);
    values.push(encodeColumn(dialect, field, input.data[field.name]));
  }
  if (input.translations && schemaHasLocalizedFields(schema.fields)) {
    columns.push(LOCALE_TRANSLATIONS_COLUMN);
    values.push(serializeTranslations(input.translations));
  }
  const res = await tableWrite(() =>
    executeRawSql(
      ctx.payload,
      `INSERT INTO ${tableName(ctx, schema.slug)} (${columns.map((c) => (c === LOCALE_TRANSLATIONS_COLUMN ? `"${c}"` : quoteSqlIdentifier(c))).join(', ')}) VALUES (${columns.map(() => '?').join(', ')}) RETURNING *`,
      values,
      sqlOptions(ctx),
    ),
  );
  return tableRow(dialect, schema, res.rows[0] as Record<string, unknown>);
}

async function tableUpdate(ctx: StorageContext, schema: StoredCustomSchema, id: string | number, input: EntryWrite): Promise<CustomEntry> {
  const dialect = getActiveSqlDialect(ctx.payload);
  const numeric = numericId(String(id));
  if (numeric === null) throw new StorageConflictError('Entry not found.');
  const sets = ['"slug" = ?', '"status" = ?', '"updated_at" = ?'];
  const values: unknown[] = [input.slug, input.status, nowIso()];
  for (const field of schema.fields) {
    sets.push(`${quoteSqlIdentifier(field.name)} = ?`);
    values.push(encodeColumn(dialect, field, input.data[field.name]));
  }
  if (input.translations !== undefined && schemaHasLocalizedFields(schema.fields)) {
    sets.push(`"${LOCALE_TRANSLATIONS_COLUMN}" = ?`);
    values.push(serializeTranslations(input.translations));
  }
  const res = await tableWrite(() =>
    executeRawSql(ctx.payload, `UPDATE ${tableName(ctx, schema.slug)} SET ${sets.join(', ')} WHERE "id" = ? RETURNING *`, [...values, numeric], sqlOptions(ctx)),
  );
  if (!res.rows[0]) throw new StorageConflictError('Entry not found.');
  return tableRow(dialect, schema, res.rows[0]);
}

async function tableDelete(ctx: StorageContext, schema: StoredCustomSchema, id: string | number): Promise<CustomEntry | null> {
  const numeric = numericId(String(id));
  if (numeric === null) return null;
  const res = await executeRawSql(ctx.payload, `DELETE FROM ${tableName(ctx, schema.slug)} WHERE "id" = ? RETURNING *`, [numeric], sqlOptions(ctx));
  return res.rows[0] ? tableRow(getActiveSqlDialect(ctx.payload), schema, res.rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

const registry = new Map<string, StorageEngineDriver>();

function seed(): void {
  if (!registry.has('jsonb')) registry.set('jsonb', jsonbStorageEngineDriver);
  if (!registry.has('table')) registry.set('table', tableStorageEngineDriver);
}

export function registerStorageEngineDriver(driver: StorageEngineDriver): void {
  seed();
  if (!driver || typeof driver.id !== 'string' || !STORAGE_ENGINE_ID_REGEX.test(driver.id)) {
    throw new UnregisteredStorageEngineError(String(driver?.id));
  }
  for (const method of ['provision', 'evolve', 'archive', 'listEntries', 'getEntry', 'createEntry', 'updateEntry', 'deleteEntry'] as const) {
    if (typeof driver[method] !== 'function') throw new Error(`Storage engine "${driver.id}" is missing ${method}().`);
  }
  registry.set(driver.id, driver);
}

/** Fails closed on an unknown engine. Never falls back to `jsonb` or `table`. */
export function getStorageEngineDriver(engine: string): StorageEngineDriver {
  seed();
  const driver = typeof engine === 'string' ? registry.get(engine) : undefined;
  if (!driver) throw new UnregisteredStorageEngineError(String(engine));
  return driver;
}

export function hasStorageEngineDriver(engine: string): boolean {
  seed();
  return registry.has(engine);
}

export function listRegisteredStorageEngines(): Array<{ id: string; requiresDdl: boolean }> {
  seed();
  return [...registry.values()].map((d) => ({ id: d.id, requiresDdl: d.requiresDdl }));
}

export function resetStorageEngineRegistry(): void {
  registry.clear();
}
