import { createHash } from 'node:crypto';
import {
  RESERVED_SQL_KEYWORDS,
  SQL_IDENTIFIER_REGEX,
  type CustomFieldDefinition,
} from '@sartham/sdk/schemas/customEntryContracts';

/**
 * Pure dual-dialect DDL builder for `table` storage. Emits only `CREATE TABLE`, `CREATE INDEX`,
 * `ALTER TABLE ... ADD COLUMN` and `ALTER TABLE ... RENAME TO`. Never `DROP` of data. The single exception is
 * `DROP INDEX IF EXISTS` for a stale global unique index of a field that became `localized`.
 */

export type SqlDialect = 'sqlite' | 'postgres';

export const MAX_SQL_IDENTIFIER_BYTES = 63;
export const DEFAULT_POSTGRES_SCHEMA = 'public';
export const RESERVED_SYSTEM_COLUMNS: readonly string[] = ['id', 'slug', 'status', 'ai_batch_id', 'created_at', 'updated_at'];

const KEYWORDS = new Set(RESERVED_SQL_KEYWORDS);
const HASH_LEN = 8;

export class UnsafeSqlIdentifierError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeSqlIdentifierError';
  }
}

/** Throws unless the value is a lowercase SQL identifier of at most 63 bytes that is not a keyword. */
export function assertSafeSqlIdentifier(name: unknown, label = 'identifier'): string {
  if (typeof name !== 'string' || !SQL_IDENTIFIER_REGEX.test(name)) {
    throw new UnsafeSqlIdentifierError(`Unsafe SQL ${label}.`);
  }
  if (Buffer.byteLength(name, 'utf8') > MAX_SQL_IDENTIFIER_BYTES) throw new UnsafeSqlIdentifierError(`SQL ${label} exceeds 63 bytes.`);
  if (KEYWORDS.has(name)) throw new UnsafeSqlIdentifierError(`SQL ${label} must not be a keyword.`);
  return name;
}

const shortHash = (input: string) => createHash('sha256').update(input, 'utf8').digest('hex').slice(0, HASH_LEN);

/**
 * Normalizes any non-empty string into a safe identifier. Values over 63 bytes are truncated and
 * suffixed with `_<8 hex>` from the SHA-256 of the original input, so long names never collide.
 */
export function boundSqlIdentifier(input: string): string {
  if (typeof input !== 'string' || input.length === 0) throw new UnsafeSqlIdentifierError('SQL identifier is empty.');
  let base = input
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+/, '');
  if (!/^[a-z]/.test(base)) base = `x_${base}`;
  if (base.length < 2) base = `${base}_x`;
  if (KEYWORDS.has(base)) base = `${base}_x`;
  if (base.length > MAX_SQL_IDENTIFIER_BYTES) {
    const head = base.slice(0, MAX_SQL_IDENTIFIER_BYTES - HASH_LEN - 1).replace(/_+$/, '');
    base = `${head}_${shortHash(input)}`;
  }
  return assertSafeSqlIdentifier(base);
}

export function quoteSqlIdentifier(name: string): string {
  return `"${assertSafeSqlIdentifier(name)}"`;
}

export function qualifyTableName(table: string, dialect: SqlDialect, pgSchema: string = DEFAULT_POSTGRES_SCHEMA): string {
  const quoted = quoteSqlIdentifier(table);
  return dialect === 'postgres' ? `${quoteSqlIdentifier(pgSchema)}.${quoted}` : quoted;
}

/** `ext_<slug>` bounded to 63 bytes. Slugs are already SQL-safe (`table` mode only). */
export function getDynamicTableName(slug: string): string {
  assertSafeSqlIdentifier(slug, 'table slug');
  const name = `ext_${slug}`;
  return name.length <= MAX_SQL_IDENTIFIER_BYTES ? name : boundSqlIdentifier(name);
}

const boundJoin = (...parts: string[]) => {
  const joined = parts.join('_');
  return joined.length <= MAX_SQL_IDENTIFIER_BYTES ? assertSafeSqlIdentifier(joined) : boundSqlIdentifier(joined);
};

export function getDynamicIndexName(table: string, column: string, unique: boolean): string {
  return boundJoin(table, column, unique ? 'uidx' : 'idx');
}

export function getArchiveTableName(table: string, timestamp: Date | string = new Date()): string {
  const ts = (timestamp instanceof Date ? timestamp.toISOString() : timestamp).replace(/[^0-9]/g, '').slice(0, 14);
  return boundJoin(table, 'arch', ts || '0');
}

/** Maps a custom field to its dialect column type. */
export function mapFieldToSqlType(field: Pick<CustomFieldDefinition, 'type' | 'hasMany'>, dialect: SqlDialect): string {
  const pg = dialect === 'postgres';
  switch (field.type) {
    case 'number':
      return pg ? 'DOUBLE PRECISION' : 'REAL';
    case 'boolean':
      return pg ? 'BOOLEAN' : 'INTEGER';
    case 'date':
      return pg ? 'TIMESTAMPTZ' : 'TEXT';
    case 'text':
    case 'textarea':
    case 'select':
    case 'radio':
      return 'TEXT';
    case 'relationship':
    case 'upload':
      return field.hasMany ? (pg ? 'JSONB' : 'TEXT') : 'TEXT';
    default:
      // richText, checkboxGroup, tags, array, json and extension types store JSON.
      return pg ? 'JSONB' : 'TEXT';
  }
}

export interface DdlSchemaInput {
  slug: string;
  fields: readonly CustomFieldDefinition[];
  indexes?: readonly { fields: readonly string[]; unique?: boolean }[];
}

export interface DdlOptions {
  pgSchema?: string;
}

function assertColumn(name: string): string {
  assertSafeSqlIdentifier(name, 'column');
  if (RESERVED_SYSTEM_COLUMNS.includes(name)) throw new UnsafeSqlIdentifierError(`Column "${name}" is reserved.`);
  return name;
}

function systemColumns(dialect: SqlDialect): string[] {
  const pg = dialect === 'postgres';
  return [
    pg ? '"id" BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY' : '"id" INTEGER PRIMARY KEY AUTOINCREMENT',
    '"slug" TEXT NOT NULL UNIQUE',
    `"status" TEXT NOT NULL DEFAULT 'draft'`,
    '"ai_batch_id" TEXT',
    pg ? '"created_at" TIMESTAMPTZ NOT NULL DEFAULT now()' : `"created_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
    pg ? '"updated_at" TIMESTAMPTZ NOT NULL DEFAULT now()' : `"updated_at" TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))`,
  ];
}

/** Per-locale values of a `table` schema (S6). The leading underscore keeps it clear of every field column. */
export const LOCALE_TRANSLATIONS_COLUMN = '_translations';
const QUOTED_TRANSLATIONS_COLUMN = `"${LOCALE_TRANSLATIONS_COLUMN}"`;

export function schemaHasLocalizedFields(fields: readonly Pick<CustomFieldDefinition, 'localized'>[]): boolean {
  return fields.some((field) => field.localized === true);
}

const translationsColumnType = (dialect: SqlDialect) => (dialect === 'postgres' ? 'JSONB' : 'TEXT');

export function generateCreateTableSQL(schema: DdlSchemaInput, dialect: SqlDialect, options: DdlOptions = {}): string {
  const table = qualifyTableName(getDynamicTableName(schema.slug), dialect, options.pgSchema);
  const seen = new Set<string>();
  const cols = schema.fields.map((field) => {
    const name = assertColumn(field.name);
    if (seen.has(name)) throw new UnsafeSqlIdentifierError(`Duplicate column "${name}".`);
    seen.add(name);
    return `${quoteSqlIdentifier(name)} ${mapFieldToSqlType(field, dialect)}`;
  });
  if (schemaHasLocalizedFields(schema.fields)) cols.push(`${QUOTED_TRANSLATIONS_COLUMN} ${translationsColumnType(dialect)}`);
  return `CREATE TABLE IF NOT EXISTS ${table} (${[...systemColumns(dialect), ...cols].join(', ')});`;
}

export function generateCreateIndexSQL(schema: DdlSchemaInput, dialect: SqlDialect, options: DdlOptions = {}): string[] {
  const tableName = getDynamicTableName(schema.slug);
  const table = qualifyTableName(tableName, dialect, options.pgSchema);
  const out: string[] = [];
  const add = (columns: readonly string[], unique: boolean) => {
    const cols = columns.map((c) => (RESERVED_SYSTEM_COLUMNS.includes(c) ? assertSafeSqlIdentifier(c) : assertColumn(c)));
    const idx = getDynamicIndexName(tableName, cols.join('_'), unique);
    out.push(`CREATE ${unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quoteSqlIdentifier(idx)} ON ${table} (${cols.map(quoteSqlIdentifier).join(', ')});`);
  };
  add(['slug'], true);
  add(['status'], false);
  // A localized unique field is unique per locale, so the global index is not created. The ledger enforces it.
  for (const field of schema.fields) if (field.validation?.unique && field.localized !== true) add([field.name], true);
  for (const index of schema.indexes ?? []) add(index.fields, index.unique === true);
  return out;
}

function sqlLiteral(value: unknown, dialect: SqlDialect): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return dialect === 'postgres' ? (value ? 'TRUE' : 'FALSE') : value ? '1' : '0';
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new UnsafeSqlIdentifierError('Default value is not a safe SQL literal.');
}

export interface AlterAddColumnOptions extends DdlOptions {
  existingField?: Pick<CustomFieldDefinition, 'type' | 'hasMany'>;
}

/** `ADD COLUMN` only. A required field needs a safe literal default, and a type change is refused. */
export function generateAlterAddColumnSQL(
  slug: string,
  field: CustomFieldDefinition,
  dialect: SqlDialect,
  options: AlterAddColumnOptions = {},
): string {
  const name = assertColumn(field.name);
  if (options.existingField) {
    if (mapFieldToSqlType(options.existingField, dialect) !== mapFieldToSqlType(field, dialect) || options.existingField.type !== field.type) {
      throw new UnsafeSqlIdentifierError(`Changing the type of column "${name}" is not supported.`);
    }
    throw new UnsafeSqlIdentifierError(`Column "${name}" already exists.`);
  }
  const table = qualifyTableName(getDynamicTableName(slug), dialect, options.pgSchema);
  const type = mapFieldToSqlType(field, dialect);
  const required = field.required === true || field.validation?.required === true;
  let suffix = '';
  if (required) {
    if (field.defaultValue === undefined || field.defaultValue === null) {
      throw new UnsafeSqlIdentifierError(`Required column "${name}" needs a safe default value.`);
    }
    suffix = ` NOT NULL DEFAULT ${sqlLiteral(field.defaultValue, dialect)}`;
  } else if (field.defaultValue !== undefined && field.defaultValue !== null && typeof field.defaultValue !== 'object') {
    suffix = ` DEFAULT ${sqlLiteral(field.defaultValue, dialect)}`;
  }
  return `ALTER TABLE ${table} ADD COLUMN ${quoteSqlIdentifier(name)} ${type}${suffix};`;
}

/** Additive `ADD COLUMN` of the nullable `_translations` column. */
export function generateAddTranslationsColumnSQL(slug: string, dialect: SqlDialect, options: DdlOptions = {}): string {
  const table = qualifyTableName(getDynamicTableName(slug), dialect, options.pgSchema);
  return `ALTER TABLE ${table} ADD COLUMN ${QUOTED_TRANSLATIONS_COLUMN} ${translationsColumnType(dialect)};`;
}

/** Drops the global `uidx_ext_*` unique index that a field had before it became `localized`. Idempotent. */
export function generateDropObsoleteLocalizedUniqueIndexSQL(slug: string, column: string, dialect: SqlDialect, options: DdlOptions = {}): string {
  const tableName = getDynamicTableName(slug);
  const idx = quoteSqlIdentifier(getDynamicIndexName(tableName, assertColumn(column), true));
  return `DROP INDEX IF EXISTS ${dialect === 'postgres' ? `${quoteSqlIdentifier(options.pgSchema ?? DEFAULT_POSTGRES_SCHEMA)}.` : ''}${idx};`;
}

export interface ArchiveTableOptions extends DdlOptions {
  timestamp?: Date | string;
}

/** Renames `ext_<slug>` to `ext_<slug>_arch_<ts>`. The target is never schema-qualified. */
export function generateArchiveTableSQL(slug: string, dialect: SqlDialect, options: ArchiveTableOptions = {}): string {
  const tableName = getDynamicTableName(slug);
  const target = getArchiveTableName(tableName, options.timestamp);
  return `ALTER TABLE ${qualifyTableName(tableName, dialect, options.pgSchema)} RENAME TO ${quoteSqlIdentifier(target)};`;
}
