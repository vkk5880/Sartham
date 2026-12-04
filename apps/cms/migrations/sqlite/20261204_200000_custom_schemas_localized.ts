import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

/**
 * V2-M7 (7.4.2): localized storage for the Door 1 collections, written as Payload derives the columns from the config.
 * Hand-written: no .json snapshot. Every step is guarded so a database that already has a piece is left alone.
 * Ledger rows written before this migration receive locale `*`, which keeps their V1 hash valid.
 */
const COLUMNS = [
  ['custom_schemas', 'default_locale', 'text'],
  ['custom_schemas', 'supported_locales', 'text'],
  ['custom_entries', 'translations', 'text'],
  ['custom_entry_unique_keys', 'locale', "text DEFAULT '*' NOT NULL"],
] as const

type Args = MigrateUpArgs | MigrateDownArgs

async function existingColumns({ db }: Args, table: string): Promise<Set<string>> {
  const rows = (await db.all(sql.raw(`PRAGMA table_info(\`${table}\`)`))) as Array<{ name?: unknown }>
  return new Set(rows.map((row) => String(row.name)))
}

export async function up(args: MigrateUpArgs): Promise<void> {
  for (const [table, name, definition] of COLUMNS) {
    if ((await existingColumns(args, table)).has(name)) continue
    await args.db.run(sql.raw(`ALTER TABLE \`${table}\` ADD COLUMN \`${name}\` ${definition};`))
  }
  await args.db.run(sql`DROP INDEX IF EXISTS \`schemaSlug_fieldName_valueHash_idx\`;`)
  await args.db.run(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS \`schemaSlug_locale_fieldName_valueHash_idx\` ON \`custom_entry_unique_keys\` (\`schema_slug\`,\`locale\`,\`field_name\`,\`value_hash\`);`,
  )
}

export async function down(args: MigrateDownArgs): Promise<void> {
  // The new index references `locale`, so it goes first. Hashes embed the locale, so the old index cannot collide.
  await args.db.run(sql`DROP INDEX IF EXISTS \`schemaSlug_locale_fieldName_valueHash_idx\`;`)
  await args.db.run(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS \`schemaSlug_fieldName_valueHash_idx\` ON \`custom_entry_unique_keys\` (\`schema_slug\`,\`field_name\`,\`value_hash\`);`,
  )
  for (const [table, name] of COLUMNS) {
    if (!(await existingColumns(args, table)).has(name)) continue
    await args.db.run(sql.raw(`ALTER TABLE \`${table}\` DROP COLUMN \`${name}\`;`))
  }
}
