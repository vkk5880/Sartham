import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

/**
 * V2-M7 (7.2.1): admin visibility columns on `site_settings`, written as Payload derives them from the config.
 * Hand-written: no .json snapshot. Each ADD COLUMN is guarded so a database that already has the column is left alone.
 */
const COLUMNS = [
  ['visibility_hidden_nav_groups', "text DEFAULT '[]'"],
  ['visibility_hidden_nav_items', "text DEFAULT '[]'"],
  ['visibility_hidden_dashboard_cards', "text DEFAULT '[]'"],
  ['visibility_discourage_search_engines', 'integer DEFAULT false'],
] as const

async function existingColumns({ db }: MigrateUpArgs | MigrateDownArgs): Promise<Set<string>> {
  const rows = (await db.all(sql`PRAGMA table_info(\`site_settings\`)`)) as Array<{ name?: unknown }>
  return new Set(rows.map((row) => String(row.name)))
}

export async function up(args: MigrateUpArgs): Promise<void> {
  const present = await existingColumns(args)
  for (const [name, definition] of COLUMNS) {
    if (present.has(name)) continue
    await args.db.run(sql.raw(`ALTER TABLE \`site_settings\` ADD COLUMN \`${name}\` ${definition};`))
  }
}

export async function down(args: MigrateDownArgs): Promise<void> {
  const present = await existingColumns(args)
  for (const [name] of COLUMNS) {
    if (!present.has(name)) continue
    await args.db.run(sql.raw(`ALTER TABLE \`site_settings\` DROP COLUMN \`${name}\`;`))
  }
}
