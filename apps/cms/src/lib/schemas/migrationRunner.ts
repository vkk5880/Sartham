import { sql } from '@payloadcms/db-sqlite';
import type { Payload, PayloadRequest } from 'payload';
import { redactPostgresError } from '@/db/migrations';
import {
  DEFAULT_POSTGRES_SCHEMA,
  generateAddTranslationsColumnSQL,
  generateAlterAddColumnSQL,
  generateArchiveTableSQL,
  generateCreateIndexSQL,
  generateCreateTableSQL,
  generateDropObsoleteLocalizedUniqueIndexSQL,
  getDynamicTableName,
  LOCALE_TRANSLATIONS_COLUMN,
  schemaHasLocalizedFields,
  type DdlSchemaInput,
  type SqlDialect,
} from '@/lib/schemas/ddl';

/**
 * Raw SQL seam for `table` storage. Statements run on the active Payload adapter (libSQL or pg),
 * inside the caller's Payload transaction when one is given. Values are always bound parameters.
 */

type SQLChunk = ReturnType<typeof sql>;

export interface RawSqlOptions {
  req?: Pick<PayloadRequest, 'transactionID'> | null;
  /** A drizzle transaction handle to run on instead of the adapter's default connection. */
  txClient?: unknown;
}

export interface RawSqlResult {
  rows: Record<string, unknown>[];
  rowsAffected: number;
}

export function getActiveSqlDialect(payload: Pick<Payload, 'db'>): SqlDialect {
  return (payload.db as { name?: string }).name === 'postgres' ? 'postgres' : 'sqlite';
}

export function getActivePostgresSchema(payload: Pick<Payload, 'db'>): string {
  const db = payload.db as {
    schemaName?: unknown;
    pool?: { options?: { options?: unknown; connectionString?: unknown } };
    poolOptions?: { options?: unknown; connectionString?: unknown };
  };
  if (typeof db.schemaName === 'string' && db.schemaName) return db.schemaName;
  const opts = db.pool?.options ?? db.poolOptions;
  const candidates: unknown[] = [opts?.options];
  if (typeof opts?.connectionString === 'string') {
    try {
      candidates.push(new URL(opts.connectionString).searchParams.get('options'));
    } catch {
      // ignore unparsable connection strings
    }
  }
  for (const c of candidates) {
    if (typeof c !== 'string') continue;
    const m = /search_path(?:=|\s*=\s*)\s*"?([A-Za-z_][A-Za-z0-9_$]*)"?/.exec(c);
    if (m) return m[1];
  }
  return DEFAULT_POSTGRES_SCHEMA;
}

async function resolveHandle(payload: Pick<Payload, 'db'>, options: RawSqlOptions): Promise<any> {
  if (options.txClient) return options.txClient;
  const db = payload.db as any;
  const raw = options.req?.transactionID;
  const txId = raw instanceof Promise ? await raw : raw;
  return (txId !== undefined && txId !== null && db.sessions?.[txId]?.db) || db.drizzle;
}

/** Builds a drizzle SQL object from `?` placeholders so every value is bound, never interpolated. */
function toSql(text: string, params: readonly unknown[]): SQLChunk {
  if (params.length === 0) return sql.raw(text);
  const parts = text.split('?');
  if (parts.length - 1 !== params.length) throw new Error('Placeholder count does not match parameter count.');
  const strings = Object.assign([...parts], { raw: [...parts] }) as unknown as TemplateStringsArray;
  return sql(strings, ...params);
}

const RETURNS_ROWS = /^\s*(select|pragma|with)\b|\breturning\b/i;

/** Executes one statement. Errors on PostgreSQL are redacted before they leave this module. */
export async function executeRawSql(
  payload: Pick<Payload, 'db'>,
  text: string,
  params: readonly unknown[] = [],
  options: RawSqlOptions = {},
): Promise<RawSqlResult> {
  const handle = await resolveHandle(payload, options);
  const statement = toSql(text, params);
  const dialect = getActiveSqlDialect(payload);
  try {
    if (dialect === 'postgres') {
      const res = await handle.execute(statement);
      return { rows: (res?.rows ?? []) as Record<string, unknown>[], rowsAffected: Number(res?.rowCount ?? 0) };
    }
    if (RETURNS_ROWS.test(text)) {
      const rows = (await handle.all(statement)) as Record<string, unknown>[];
      return { rows, rowsAffected: rows.length };
    }
    const res = await handle.run(statement);
    return { rows: [], rowsAffected: Number(res?.rowsAffected ?? res?.changes ?? 0) };
  } catch (error) {
    throw dialect === 'postgres' ? redactPostgresError(error, process.env.DATABASE_URI ?? process.env.DATABASE_URL) : error;
  }
}

export async function introspectTableExists(payload: Pick<Payload, 'db'>, table: string, options: RawSqlOptions = {}): Promise<boolean> {
  const dialect = getActiveSqlDialect(payload);
  const res =
    dialect === 'postgres'
      ? await executeRawSql(payload, 'SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [getActivePostgresSchema(payload), table], options)
      : await executeRawSql(payload, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?", [table], options);
  return res.rows.length > 0;
}

export async function introspectTableColumns(payload: Pick<Payload, 'db'>, table: string, options: RawSqlOptions = {}): Promise<string[]> {
  const dialect = getActiveSqlDialect(payload);
  if (dialect === 'postgres') {
    const res = await executeRawSql(
      payload,
      'SELECT column_name FROM information_schema.columns WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position',
      [getActivePostgresSchema(payload), table],
      options,
    );
    return res.rows.map((r) => String(r.column_name));
  }
  const res = await executeRawSql(payload, 'SELECT name FROM pragma_table_info(?)', [table], options);
  return res.rows.map((r) => String(r.name));
}

export interface StorageStatementsResult {
  table: string;
  statements: string[];
}

/**
 * Creates `ext_<slug>` idempotently, or adds only the columns that are missing. A schema with a `localized` field also
 * gets the nullable `_translations` column, and loses the stale global unique index of a localized unique field.
 */
export async function provisionSchemaStorage(
  payload: Pick<Payload, 'db'>,
  schema: DdlSchemaInput,
  options: RawSqlOptions = {},
): Promise<StorageStatementsResult> {
  const dialect = getActiveSqlDialect(payload);
  const pgSchema = getActivePostgresSchema(payload);
  const table = getDynamicTableName(schema.slug);
  const statements: string[] = [];
  if (!(await introspectTableExists(payload, table, options))) {
    statements.push(generateCreateTableSQL(schema, dialect, { pgSchema }));
  } else {
    const existing = new Set(await introspectTableColumns(payload, table, options));
    for (const field of schema.fields) {
      if (!existing.has(field.name)) statements.push(generateAlterAddColumnSQL(schema.slug, field, dialect, { pgSchema }));
    }
    if (schemaHasLocalizedFields(schema.fields) && !existing.has(LOCALE_TRANSLATIONS_COLUMN)) {
      statements.push(generateAddTranslationsColumnSQL(schema.slug, dialect, { pgSchema }));
    }
    for (const field of schema.fields) {
      if (field.localized === true && field.validation?.unique) {
        statements.push(generateDropObsoleteLocalizedUniqueIndexSQL(schema.slug, field.name, dialect, { pgSchema }));
      }
    }
  }
  statements.push(...generateCreateIndexSQL(schema, dialect, { pgSchema }));
  for (const statement of statements) await executeRawSql(payload, statement, [], options);
  return { table, statements };
}

/** Renames `ext_<slug>` to `ext_<slug>_arch_<ts>`. Never drops. A missing table is a no-op. */
export async function archiveSchemaTableStorage(
  payload: Pick<Payload, 'db'>,
  slug: string,
  options: RawSqlOptions & { timestamp?: Date } = {},
): Promise<StorageStatementsResult> {
  const table = getDynamicTableName(slug);
  if (!(await introspectTableExists(payload, table, options))) return { table, statements: [] };
  const statement = generateArchiveTableSQL(slug, getActiveSqlDialect(payload), {
    pgSchema: getActivePostgresSchema(payload),
    timestamp: options.timestamp ?? new Date(),
  });
  await executeRawSql(payload, statement, [], options);
  return { table, statements: [statement] };
}
