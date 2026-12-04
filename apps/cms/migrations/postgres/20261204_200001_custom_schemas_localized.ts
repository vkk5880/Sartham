import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * V2-M7 (7.4.2): localized storage for the Door 1 collections. Same columns as the SQLite migration.
 * Ledger rows written before this migration receive locale `*`, which keeps their V1 hash valid.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "custom_schemas" ADD COLUMN IF NOT EXISTS "default_locale" varchar;
   ALTER TABLE "custom_schemas" ADD COLUMN IF NOT EXISTS "supported_locales" jsonb;
   ALTER TABLE "custom_entries" ADD COLUMN IF NOT EXISTS "translations" jsonb;
   ALTER TABLE "custom_entry_unique_keys" ADD COLUMN IF NOT EXISTS "locale" varchar DEFAULT '*' NOT NULL;
   DROP INDEX IF EXISTS "schemaSlug_fieldName_valueHash_idx";
   CREATE UNIQUE INDEX IF NOT EXISTS "schemaSlug_locale_fieldName_valueHash_idx" ON "custom_entry_unique_keys" USING btree ("schema_slug","locale","field_name","value_hash");`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   DROP INDEX IF EXISTS "schemaSlug_locale_fieldName_valueHash_idx";
   CREATE UNIQUE INDEX IF NOT EXISTS "schemaSlug_fieldName_valueHash_idx" ON "custom_entry_unique_keys" USING btree ("schema_slug","field_name","value_hash");
   ALTER TABLE "custom_entry_unique_keys" DROP COLUMN IF EXISTS "locale";
   ALTER TABLE "custom_entries" DROP COLUMN IF EXISTS "translations";
   ALTER TABLE "custom_schemas" DROP COLUMN IF EXISTS "supported_locales";
   ALTER TABLE "custom_schemas" DROP COLUMN IF EXISTS "default_locale";`)
}
