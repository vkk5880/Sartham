import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE TYPE "enum_users_admin_skin" AS ENUM('default', 'midnight', 'paper', 'contrast');
  ALTER TABLE "users" ADD COLUMN "admin_skin" "enum_users_admin_skin" DEFAULT 'default';`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "users" DROP COLUMN "admin_skin";
  DROP TYPE "enum_users_admin_skin";`)
}
