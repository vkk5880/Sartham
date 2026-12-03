import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   DO $$ BEGIN
    CREATE TYPE "enum_ai_settings_provider" AS ENUM('gemini', 'openai', 'anthropic', 'ollama');
   EXCEPTION WHEN duplicate_object THEN NULL;
   END $$;
  CREATE TABLE IF NOT EXISTS "ai_settings" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"provider" "enum_ai_settings_provider" DEFAULT 'gemini',
  	"default_model" varchar,
  	"ollama_base_url" varchar,
  	"api_keys_gemini" jsonb,
  	"api_keys_openai" jsonb,
  	"api_keys_anthropic" jsonb,
  	"api_keys_ollama" jsonb,
  	"settings_version" numeric DEFAULT 0,
  	"updated_at" timestamp(3) with time zone,
  	"created_at" timestamp(3) with time zone
  );
  `)
}

export async function down({ db }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   DROP TABLE IF EXISTS "ai_settings" CASCADE;
  DROP TYPE IF EXISTS "enum_ai_settings_provider";`)
}
