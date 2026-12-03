import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.run(sql`CREATE TABLE IF NOT EXISTS \`ai_settings\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`provider\` text DEFAULT 'gemini',
  	\`default_model\` text,
  	\`ollama_base_url\` text,
  	\`api_keys_gemini\` text,
  	\`api_keys_openai\` text,
  	\`api_keys_anthropic\` text,
  	\`api_keys_ollama\` text,
  	\`settings_version\` numeric DEFAULT 0,
  	\`updated_at\` text,
  	\`created_at\` text
  );
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.run(sql`DROP TABLE IF EXISTS \`ai_settings\`;`)
}
