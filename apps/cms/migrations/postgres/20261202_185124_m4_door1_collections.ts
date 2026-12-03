import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
   CREATE TYPE "enum_custom_schemas_owner_kind" AS ENUM('user', 'plugin', 'system');
  CREATE TYPE "enum_custom_schemas_status" AS ENUM('draft', 'published', 'archived');
  CREATE TYPE "enum_custom_entries_status" AS ENUM('draft', 'published', 'archived');
  CREATE TABLE "custom_schemas" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"slug" varchar NOT NULL,
  	"label" varchar NOT NULL,
  	"description" varchar,
  	"storage_engine" varchar DEFAULT 'jsonb' NOT NULL,
  	"owner_kind" "enum_custom_schemas_owner_kind" DEFAULT 'user' NOT NULL,
  	"owner_id" varchar,
  	"fields" jsonb NOT NULL,
  	"rbac_rules" jsonb NOT NULL,
  	"indexes" jsonb,
  	"puck_template_slug" varchar,
  	"live_slot_template" varchar,
  	"is_system" boolean DEFAULT false,
  	"schema_version" numeric DEFAULT 1,
  	"status" "enum_custom_schemas_status" DEFAULT 'draft' NOT NULL,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
  );
  
  CREATE TABLE "custom_entries" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"schema_slug" varchar NOT NULL,
  	"slug" varchar NOT NULL,
  	"status" "enum_custom_entries_status" DEFAULT 'draft' NOT NULL,
  	"data" jsonb NOT NULL,
  	"ai_batch_id" varchar,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
  );
  
  CREATE TABLE "custom_entry_unique_keys" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"schema_slug" varchar NOT NULL,
  	"field_name" varchar NOT NULL,
  	"value_hash" varchar NOT NULL,
  	"entry_id" varchar NOT NULL,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
  );
  
  CREATE TABLE "plugin_records" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"plugin_id" varchar NOT NULL,
  	"namespace" varchar NOT NULL,
  	"record_key" varchar NOT NULL,
  	"payload" jsonb NOT NULL,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
  );
  
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "custom_schemas_id" integer;
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "custom_entries_id" integer;
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "custom_entry_unique_keys_id" integer;
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "plugin_records_id" integer;
  CREATE UNIQUE INDEX "custom_schemas_slug_idx" ON "custom_schemas" USING btree ("slug");
  CREATE INDEX "custom_schemas_owner_id_idx" ON "custom_schemas" USING btree ("owner_id");
  CREATE INDEX "custom_schemas_status_idx" ON "custom_schemas" USING btree ("status");
  CREATE INDEX "custom_schemas_updated_at_idx" ON "custom_schemas" USING btree ("updated_at");
  CREATE INDEX "custom_schemas_created_at_idx" ON "custom_schemas" USING btree ("created_at");
  CREATE INDEX "custom_entries_schema_slug_idx" ON "custom_entries" USING btree ("schema_slug");
  CREATE INDEX "custom_entries_ai_batch_id_idx" ON "custom_entries" USING btree ("ai_batch_id");
  CREATE INDEX "custom_entries_updated_at_idx" ON "custom_entries" USING btree ("updated_at");
  CREATE INDEX "custom_entries_created_at_idx" ON "custom_entries" USING btree ("created_at");
  CREATE UNIQUE INDEX "schemaSlug_slug_idx" ON "custom_entries" USING btree ("schema_slug","slug");
  CREATE INDEX "schemaSlug_status_slug_idx" ON "custom_entries" USING btree ("schema_slug","status","slug");
  CREATE INDEX "custom_entry_unique_keys_entry_id_idx" ON "custom_entry_unique_keys" USING btree ("entry_id");
  CREATE INDEX "custom_entry_unique_keys_updated_at_idx" ON "custom_entry_unique_keys" USING btree ("updated_at");
  CREATE INDEX "custom_entry_unique_keys_created_at_idx" ON "custom_entry_unique_keys" USING btree ("created_at");
  CREATE UNIQUE INDEX "schemaSlug_fieldName_valueHash_idx" ON "custom_entry_unique_keys" USING btree ("schema_slug","field_name","value_hash");
  CREATE INDEX "plugin_records_plugin_id_idx" ON "plugin_records" USING btree ("plugin_id");
  CREATE INDEX "plugin_records_updated_at_idx" ON "plugin_records" USING btree ("updated_at");
  CREATE INDEX "plugin_records_created_at_idx" ON "plugin_records" USING btree ("created_at");
  CREATE UNIQUE INDEX "pluginId_namespace_recordKey_idx" ON "plugin_records" USING btree ("plugin_id","namespace","record_key");
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_custom_schemas_fk" FOREIGN KEY ("custom_schemas_id") REFERENCES "custom_schemas"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_custom_entries_fk" FOREIGN KEY ("custom_entries_id") REFERENCES "custom_entries"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_custom_entry_unique_keys_fk" FOREIGN KEY ("custom_entry_unique_keys_id") REFERENCES "custom_entry_unique_keys"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_plugin_records_fk" FOREIGN KEY ("plugin_records_id") REFERENCES "plugin_records"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "payload_locked_documents_rels_custom_schemas_id_idx" ON "payload_locked_documents_rels" USING btree ("custom_schemas_id");
  CREATE INDEX "payload_locked_documents_rels_custom_entries_id_idx" ON "payload_locked_documents_rels" USING btree ("custom_entries_id");
  CREATE INDEX "payload_locked_documents_rels_custom_entry_unique_keys_i_idx" ON "payload_locked_documents_rels" USING btree ("custom_entry_unique_keys_id");
  CREATE INDEX "payload_locked_documents_rels_plugin_records_id_idx" ON "payload_locked_documents_rels" USING btree ("plugin_records_id");`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "custom_schemas" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "custom_entries" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "custom_entry_unique_keys" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "plugin_records" DISABLE ROW LEVEL SECURITY;
  DROP TABLE "custom_schemas" CASCADE;
  DROP TABLE "custom_entries" CASCADE;
  DROP TABLE "custom_entry_unique_keys" CASCADE;
  DROP TABLE "plugin_records" CASCADE;
  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_custom_schemas_fk";
  
  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_custom_entries_fk";
  
  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_custom_entry_unique_keys_fk";
  
  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT IF EXISTS "payload_locked_documents_rels_plugin_records_fk";
  
  DROP INDEX "payload_locked_documents_rels_custom_schemas_id_idx";
  DROP INDEX "payload_locked_documents_rels_custom_entries_id_idx";
  DROP INDEX "payload_locked_documents_rels_custom_entry_unique_keys_i_idx";
  DROP INDEX "payload_locked_documents_rels_plugin_records_id_idx";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "custom_schemas_id";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "custom_entries_id";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "custom_entry_unique_keys_id";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "plugin_records_id";
  DROP TYPE "enum_custom_schemas_owner_kind";
  DROP TYPE "enum_custom_schemas_status";
  DROP TYPE "enum_custom_entries_status";`)
}
