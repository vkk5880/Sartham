import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

/**
 * V2-M8 (8.2.1): feed index and a partial GIN index for full-text search over published posts. The indexed expression
 * is the one `GET /api/search` matches against, so the planner can use the index. Language config is `simple`.
 * Hand-written: no .json snapshot, because both indexes sit outside Payload's generated schema.
 */
export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE INDEX IF NOT EXISTS "posts_status_published_at_idx" ON "posts" USING btree ("_status", "published_at" DESC, "id" DESC);
   CREATE INDEX IF NOT EXISTS "posts_fts_gin_idx" ON "posts" USING GIN ((setweight(to_tsvector('simple', coalesce("title", '')), 'A') || setweight(to_tsvector('simple', coalesce("excerpt", '')), 'B'))) WHERE "_status" = 'published';`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   DROP INDEX IF EXISTS "posts_fts_gin_idx";
   DROP INDEX IF EXISTS "posts_status_published_at_idx";`)
}
