import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/** V2-M7 (7.2.1): admin visibility columns on `site_settings`. Same columns as the SQLite migration. */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "site_settings" ADD COLUMN IF NOT EXISTS "visibility_hidden_nav_groups" jsonb DEFAULT '[]'::jsonb;
   ALTER TABLE "site_settings" ADD COLUMN IF NOT EXISTS "visibility_hidden_nav_items" jsonb DEFAULT '[]'::jsonb;
   ALTER TABLE "site_settings" ADD COLUMN IF NOT EXISTS "visibility_hidden_dashboard_cards" jsonb DEFAULT '[]'::jsonb;
   ALTER TABLE "site_settings" ADD COLUMN IF NOT EXISTS "visibility_discourage_search_engines" boolean DEFAULT false;`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "site_settings" DROP COLUMN IF EXISTS "visibility_hidden_nav_groups";
   ALTER TABLE "site_settings" DROP COLUMN IF EXISTS "visibility_hidden_nav_items";
   ALTER TABLE "site_settings" DROP COLUMN IF EXISTS "visibility_hidden_dashboard_cards";
   ALTER TABLE "site_settings" DROP COLUMN IF EXISTS "visibility_discourage_search_engines";`)
}
