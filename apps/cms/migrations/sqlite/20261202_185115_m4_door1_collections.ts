import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.run(sql`CREATE TABLE \`custom_schemas\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`slug\` text NOT NULL,
  	\`label\` text NOT NULL,
  	\`description\` text,
  	\`storage_engine\` text DEFAULT 'jsonb' NOT NULL,
  	\`owner_kind\` text DEFAULT 'user' NOT NULL,
  	\`owner_id\` text,
  	\`fields\` text NOT NULL,
  	\`rbac_rules\` text NOT NULL,
  	\`indexes\` text,
  	\`puck_template_slug\` text,
  	\`live_slot_template\` text,
  	\`is_system\` integer DEFAULT false,
  	\`schema_version\` numeric DEFAULT 1,
  	\`status\` text DEFAULT 'draft' NOT NULL,
  	\`updated_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  	\`created_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
  );
  `)
  await db.run(sql`CREATE UNIQUE INDEX \`custom_schemas_slug_idx\` ON \`custom_schemas\` (\`slug\`);`)
  await db.run(sql`CREATE INDEX \`custom_schemas_owner_id_idx\` ON \`custom_schemas\` (\`owner_id\`);`)
  await db.run(sql`CREATE INDEX \`custom_schemas_status_idx\` ON \`custom_schemas\` (\`status\`);`)
  await db.run(sql`CREATE INDEX \`custom_schemas_updated_at_idx\` ON \`custom_schemas\` (\`updated_at\`);`)
  await db.run(sql`CREATE INDEX \`custom_schemas_created_at_idx\` ON \`custom_schemas\` (\`created_at\`);`)
  await db.run(sql`CREATE TABLE \`custom_entries\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`schema_slug\` text NOT NULL,
  	\`slug\` text NOT NULL,
  	\`status\` text DEFAULT 'draft' NOT NULL,
  	\`data\` text NOT NULL,
  	\`ai_batch_id\` text,
  	\`updated_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  	\`created_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
  );
  `)
  await db.run(sql`CREATE INDEX \`custom_entries_schema_slug_idx\` ON \`custom_entries\` (\`schema_slug\`);`)
  await db.run(sql`CREATE INDEX \`custom_entries_ai_batch_id_idx\` ON \`custom_entries\` (\`ai_batch_id\`);`)
  await db.run(sql`CREATE INDEX \`custom_entries_updated_at_idx\` ON \`custom_entries\` (\`updated_at\`);`)
  await db.run(sql`CREATE INDEX \`custom_entries_created_at_idx\` ON \`custom_entries\` (\`created_at\`);`)
  await db.run(sql`CREATE UNIQUE INDEX \`schemaSlug_slug_idx\` ON \`custom_entries\` (\`schema_slug\`,\`slug\`);`)
  await db.run(sql`CREATE INDEX \`schemaSlug_status_slug_idx\` ON \`custom_entries\` (\`schema_slug\`,\`status\`,\`slug\`);`)
  await db.run(sql`CREATE TABLE \`custom_entry_unique_keys\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`schema_slug\` text NOT NULL,
  	\`field_name\` text NOT NULL,
  	\`value_hash\` text NOT NULL,
  	\`entry_id\` text NOT NULL,
  	\`updated_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  	\`created_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
  );
  `)
  await db.run(sql`CREATE INDEX \`custom_entry_unique_keys_entry_id_idx\` ON \`custom_entry_unique_keys\` (\`entry_id\`);`)
  await db.run(sql`CREATE INDEX \`custom_entry_unique_keys_updated_at_idx\` ON \`custom_entry_unique_keys\` (\`updated_at\`);`)
  await db.run(sql`CREATE INDEX \`custom_entry_unique_keys_created_at_idx\` ON \`custom_entry_unique_keys\` (\`created_at\`);`)
  await db.run(sql`CREATE UNIQUE INDEX \`schemaSlug_fieldName_valueHash_idx\` ON \`custom_entry_unique_keys\` (\`schema_slug\`,\`field_name\`,\`value_hash\`);`)
  await db.run(sql`CREATE TABLE \`plugin_records\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`plugin_id\` text NOT NULL,
  	\`namespace\` text NOT NULL,
  	\`record_key\` text NOT NULL,
  	\`payload\` text NOT NULL,
  	\`updated_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  	\`created_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
  );
  `)
  await db.run(sql`CREATE INDEX \`plugin_records_plugin_id_idx\` ON \`plugin_records\` (\`plugin_id\`);`)
  await db.run(sql`CREATE INDEX \`plugin_records_updated_at_idx\` ON \`plugin_records\` (\`updated_at\`);`)
  await db.run(sql`CREATE INDEX \`plugin_records_created_at_idx\` ON \`plugin_records\` (\`created_at\`);`)
  await db.run(sql`CREATE UNIQUE INDEX \`pluginId_namespace_recordKey_idx\` ON \`plugin_records\` (\`plugin_id\`,\`namespace\`,\`record_key\`);`)
  await db.run(sql`ALTER TABLE \`payload_locked_documents_rels\` ADD \`custom_schemas_id\` integer REFERENCES custom_schemas(id);`)
  await db.run(sql`ALTER TABLE \`payload_locked_documents_rels\` ADD \`custom_entries_id\` integer REFERENCES custom_entries(id);`)
  await db.run(sql`ALTER TABLE \`payload_locked_documents_rels\` ADD \`custom_entry_unique_keys_id\` integer REFERENCES custom_entry_unique_keys(id);`)
  await db.run(sql`ALTER TABLE \`payload_locked_documents_rels\` ADD \`plugin_records_id\` integer REFERENCES plugin_records(id);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_custom_schemas_id_idx\` ON \`payload_locked_documents_rels\` (\`custom_schemas_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_custom_entries_id_idx\` ON \`payload_locked_documents_rels\` (\`custom_entries_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_custom_entry_unique_keys_i_idx\` ON \`payload_locked_documents_rels\` (\`custom_entry_unique_keys_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_plugin_records_id_idx\` ON \`payload_locked_documents_rels\` (\`plugin_records_id\`);`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.run(sql`DROP TABLE \`custom_schemas\`;`)
  await db.run(sql`DROP TABLE \`custom_entries\`;`)
  await db.run(sql`DROP TABLE \`custom_entry_unique_keys\`;`)
  await db.run(sql`DROP TABLE \`plugin_records\`;`)
  await db.run(sql`PRAGMA foreign_keys=OFF;`)
  await db.run(sql`CREATE TABLE \`__new_payload_locked_documents_rels\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`order\` integer,
  	\`parent_id\` integer NOT NULL,
  	\`path\` text NOT NULL,
  	\`users_id\` integer,
  	\`media_id\` integer,
  	\`pages_id\` integer,
  	\`posts_id\` integer,
  	\`audit_logs_id\` integer,
  	\`pending_approvals_id\` integer,
  	\`jobs_id\` integer,
  	\`template_routes_id\` integer,
  	\`navigation_menus_id\` integer,
  	\`subscription_tiers_id\` integer,
  	\`subscriptions_id\` integer,
  	\`billing_events_id\` integer,
  	\`puck_templates_id\` integer,
  	\`forms_id\` integer,
  	\`form_submissions_id\` integer,
  	FOREIGN KEY (\`parent_id\`) REFERENCES \`payload_locked_documents\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`users_id\`) REFERENCES \`users\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`media_id\`) REFERENCES \`media\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`pages_id\`) REFERENCES \`pages\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`posts_id\`) REFERENCES \`posts\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`audit_logs_id\`) REFERENCES \`audit_logs\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`pending_approvals_id\`) REFERENCES \`pending_approvals\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`jobs_id\`) REFERENCES \`jobs\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`template_routes_id\`) REFERENCES \`template_routes\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`navigation_menus_id\`) REFERENCES \`navigation_menus\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`subscription_tiers_id\`) REFERENCES \`subscription_tiers\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`subscriptions_id\`) REFERENCES \`subscriptions\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`billing_events_id\`) REFERENCES \`billing_events\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`puck_templates_id\`) REFERENCES \`puck_templates\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`forms_id\`) REFERENCES \`forms\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`form_submissions_id\`) REFERENCES \`form_submissions\`(\`id\`) ON UPDATE no action ON DELETE cascade
  );
  `)
  await db.run(sql`INSERT INTO \`__new_payload_locked_documents_rels\`("id", "order", "parent_id", "path", "users_id", "media_id", "pages_id", "posts_id", "audit_logs_id", "pending_approvals_id", "jobs_id", "template_routes_id", "navigation_menus_id", "subscription_tiers_id", "subscriptions_id", "billing_events_id", "puck_templates_id", "forms_id", "form_submissions_id") SELECT "id", "order", "parent_id", "path", "users_id", "media_id", "pages_id", "posts_id", "audit_logs_id", "pending_approvals_id", "jobs_id", "template_routes_id", "navigation_menus_id", "subscription_tiers_id", "subscriptions_id", "billing_events_id", "puck_templates_id", "forms_id", "form_submissions_id" FROM \`payload_locked_documents_rels\`;`)
  await db.run(sql`DROP TABLE \`payload_locked_documents_rels\`;`)
  await db.run(sql`ALTER TABLE \`__new_payload_locked_documents_rels\` RENAME TO \`payload_locked_documents_rels\`;`)
  await db.run(sql`PRAGMA foreign_keys=ON;`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_order_idx\` ON \`payload_locked_documents_rels\` (\`order\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_parent_idx\` ON \`payload_locked_documents_rels\` (\`parent_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_path_idx\` ON \`payload_locked_documents_rels\` (\`path\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_users_id_idx\` ON \`payload_locked_documents_rels\` (\`users_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_media_id_idx\` ON \`payload_locked_documents_rels\` (\`media_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_pages_id_idx\` ON \`payload_locked_documents_rels\` (\`pages_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_posts_id_idx\` ON \`payload_locked_documents_rels\` (\`posts_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_audit_logs_id_idx\` ON \`payload_locked_documents_rels\` (\`audit_logs_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_pending_approvals_id_idx\` ON \`payload_locked_documents_rels\` (\`pending_approvals_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_jobs_id_idx\` ON \`payload_locked_documents_rels\` (\`jobs_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_template_routes_id_idx\` ON \`payload_locked_documents_rels\` (\`template_routes_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_navigation_menus_id_idx\` ON \`payload_locked_documents_rels\` (\`navigation_menus_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_subscription_tiers_id_idx\` ON \`payload_locked_documents_rels\` (\`subscription_tiers_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_subscriptions_id_idx\` ON \`payload_locked_documents_rels\` (\`subscriptions_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_billing_events_id_idx\` ON \`payload_locked_documents_rels\` (\`billing_events_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_puck_templates_id_idx\` ON \`payload_locked_documents_rels\` (\`puck_templates_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_forms_id_idx\` ON \`payload_locked_documents_rels\` (\`forms_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_form_submissions_id_idx\` ON \`payload_locked_documents_rels\` (\`form_submissions_id\`);`)
}
