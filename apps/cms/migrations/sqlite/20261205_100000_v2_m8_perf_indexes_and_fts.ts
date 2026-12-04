import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

/**
 * V2-M8 (8.2.1): feed index and FTS5 search over published posts. Hand-written: no .json snapshot, because every object
 * here sits outside Payload's generated schema (a virtual table, its triggers and one extra index).
 * `posts_fts` rowid equals `posts.id`, so trigger deletes are keyed lookups. `title` and `excerpt` are indexed.
 * The Lexical body is not indexed. Every statement is idempotent, so a re-run changes nothing.
 */
const BACKFILL_BATCH = 500

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.run(
    sql`CREATE INDEX IF NOT EXISTS \`posts_status_published_at_idx\` ON \`posts\` (\`_status\`, \`published_at\` DESC, \`id\` DESC);`,
  )
  await db.run(
    sql`CREATE VIRTUAL TABLE IF NOT EXISTS \`posts_fts\` USING fts5(title, excerpt, slug UNINDEXED, post_id UNINDEXED);`,
  )
  // Empty first so a re-run (or a table that already held rows) ends with exactly one row per published post.
  await db.run(sql`DELETE FROM \`posts_fts\`;`)
  let lastId = 0
  for (;;) {
    const batch = (await db.all(
      sql`SELECT \`id\` FROM \`posts\` WHERE \`_status\` = 'published' AND \`id\` > ${lastId} ORDER BY \`id\` LIMIT ${BACKFILL_BATCH};`,
    )) as Array<{ id: number }>
    if (batch.length === 0) break
    const maxId = Number(batch[batch.length - 1]!.id)
    await db.run(
      sql`INSERT INTO \`posts_fts\` (rowid, title, excerpt, slug, post_id)
          SELECT \`id\`, \`title\`, \`excerpt\`, \`slug\`, \`id\` FROM \`posts\`
          WHERE \`_status\` = 'published' AND \`id\` > ${lastId} AND \`id\` <= ${maxId};`,
    )
    lastId = maxId
  }
  await db.run(sql`CREATE TRIGGER IF NOT EXISTS \`posts_fts_ai\` AFTER INSERT ON \`posts\` BEGIN
    DELETE FROM \`posts_fts\` WHERE rowid = new.\`id\`;
    INSERT INTO \`posts_fts\` (rowid, title, excerpt, slug, post_id)
      SELECT new.\`id\`, new.\`title\`, new.\`excerpt\`, new.\`slug\`, new.\`id\` WHERE new.\`_status\` = 'published';
  END;`)
  await db.run(sql`CREATE TRIGGER IF NOT EXISTS \`posts_fts_au\` AFTER UPDATE OF \`id\`, \`title\`, \`excerpt\`, \`slug\`, \`_status\` ON \`posts\` BEGIN
    DELETE FROM \`posts_fts\` WHERE rowid = old.\`id\`;
    DELETE FROM \`posts_fts\` WHERE rowid = new.\`id\`;
    INSERT INTO \`posts_fts\` (rowid, title, excerpt, slug, post_id)
      SELECT new.\`id\`, new.\`title\`, new.\`excerpt\`, new.\`slug\`, new.\`id\` WHERE new.\`_status\` = 'published';
  END;`)
  await db.run(sql`CREATE TRIGGER IF NOT EXISTS \`posts_fts_ad\` AFTER DELETE ON \`posts\` BEGIN
    DELETE FROM \`posts_fts\` WHERE rowid = old.\`id\`;
  END;`)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.run(sql`DROP TRIGGER IF EXISTS \`posts_fts_ai\`;`)
  await db.run(sql`DROP TRIGGER IF EXISTS \`posts_fts_au\`;`)
  await db.run(sql`DROP TRIGGER IF EXISTS \`posts_fts_ad\`;`)
  await db.run(sql`DROP TABLE IF EXISTS \`posts_fts\`;`)
  await db.run(sql`DROP INDEX IF EXISTS \`posts_status_published_at_idx\`;`)
}
