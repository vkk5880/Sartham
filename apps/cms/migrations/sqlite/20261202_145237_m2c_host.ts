import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-sqlite'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.run(sql`CREATE TABLE \`template_routes\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`route_pattern\` text NOT NULL,
  	\`cache_mode\` text DEFAULT 'public_cached',
  	\`ttl_seconds\` numeric DEFAULT 86400,
  	\`updated_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  	\`created_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
  );
  `)
  await db.run(sql`CREATE UNIQUE INDEX \`template_routes_route_pattern_idx\` ON \`template_routes\` (\`route_pattern\`);`)
  await db.run(sql`CREATE INDEX \`template_routes_updated_at_idx\` ON \`template_routes\` (\`updated_at\`);`)
  await db.run(sql`CREATE INDEX \`template_routes_created_at_idx\` ON \`template_routes\` (\`created_at\`);`)
  await db.run(sql`CREATE TABLE \`puck_templates\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`name\` text NOT NULL,
  	\`description\` text,
  	\`category\` text,
  	\`content\` text NOT NULL,
  	\`thumbnail\` text,
  	\`updated_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  	\`created_at\` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
  );
  `)
  await db.run(sql`CREATE INDEX \`puck_templates_updated_at_idx\` ON \`puck_templates\` (\`updated_at\`);`)
  await db.run(sql`CREATE INDEX \`puck_templates_created_at_idx\` ON \`puck_templates\` (\`created_at\`);`)
  await db.run(sql`CREATE TABLE \`theme_tokens\` (
  	\`id\` integer PRIMARY KEY NOT NULL,
  	\`active_theme_slug\` text DEFAULT 'default' NOT NULL,
  	\`active_theme_version\` text DEFAULT '1.0.0',
  	\`active_theme_revision\` text DEFAULT '',
  	\`preset_id\` text DEFAULT 'newsroom-classic' NOT NULL,
  	\`light_tokens\` text DEFAULT '{"background":"oklch(0.995 0 0)","foreground":"oklch(0.2 0.01 260)","card":"oklch(1 0 0)","cardForeground":"oklch(0.2 0.01 260)","popover":"oklch(1 0 0)","popoverForeground":"oklch(0.2 0.01 260)","primary":"oklch(0.45 0.15 255)","primaryForeground":"oklch(0.985 0 0)","secondary":"oklch(0.96 0.005 260)","secondaryForeground":"oklch(0.25 0.01 260)","muted":"oklch(0.96 0.005 260)","mutedForeground":"oklch(0.5 0.01 260)","accent":"oklch(0.94 0.02 255)","accentForeground":"oklch(0.3 0.08 255)","destructive":"oklch(0.577 0.245 27.325)","destructiveForeground":"oklch(0.985 0 0)","border":"oklch(0.9 0.005 260)","input":"oklch(0.9 0.005 260)","ring":"oklch(0.55 0.15 255)"}',
  	\`dark_tokens\` text DEFAULT '{"background":"oklch(0.17 0.01 260)","foreground":"oklch(0.96 0.005 260)","card":"oklch(0.21 0.01 260)","cardForeground":"oklch(0.96 0.005 260)","popover":"oklch(0.21 0.01 260)","popoverForeground":"oklch(0.96 0.005 260)","primary":"oklch(0.7 0.13 255)","primaryForeground":"oklch(0.17 0.01 260)","secondary":"oklch(0.27 0.01 260)","secondaryForeground":"oklch(0.96 0.005 260)","muted":"oklch(0.27 0.01 260)","mutedForeground":"oklch(0.7 0.01 260)","accent":"oklch(0.3 0.04 255)","accentForeground":"oklch(0.95 0.01 255)","destructive":"oklch(0.704 0.191 22.216)","destructiveForeground":"oklch(0.985 0 0)","border":"oklch(0.3 0.01 260)","input":"oklch(0.3 0.01 260)","ring":"oklch(0.6 0.12 255)"}',
  	\`radius\` numeric DEFAULT 0.625,
  	\`typography_heading_font\` text DEFAULT 'Newsreader',
  	\`typography_body_font\` text DEFAULT 'Inter',
  	\`typography_typeset_size\` text DEFAULT 'base',
  	\`typography_typeset_leading\` text DEFAULT 'normal',
  	\`layout_settings_color_scheme\` text DEFAULT 'auto',
  	\`layout_settings_navigation_layout\` text DEFAULT 'inline',
  	\`layout_settings_feed_layout\` text DEFAULT 'magazine',
  	\`layout_settings_post_layout\` text DEFAULT 'post-classic',
  	\`layout_settings_layout_width\` text DEFAULT 'boxed',
  	\`layout_settings_show_reading_progress\` integer DEFAULT false,
  	\`custom_settings\` text DEFAULT '{}',
  	\`approved_theme_bundles\` text DEFAULT '[]',
  	\`updated_at\` text,
  	\`created_at\` text
  );
  `)
  await db.run(sql`ALTER TABLE \`payload_locked_documents_rels\` ADD \`template_routes_id\` integer REFERENCES template_routes(id);`)
  await db.run(sql`ALTER TABLE \`payload_locked_documents_rels\` ADD \`puck_templates_id\` integer REFERENCES puck_templates(id);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_template_routes_id_idx\` ON \`payload_locked_documents_rels\` (\`template_routes_id\`);`)
  await db.run(sql`CREATE INDEX \`payload_locked_documents_rels_puck_templates_id_idx\` ON \`payload_locked_documents_rels\` (\`puck_templates_id\`);`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.run(sql`DROP TABLE \`template_routes\`;`)
  await db.run(sql`DROP TABLE \`puck_templates\`;`)
  await db.run(sql`DROP TABLE \`theme_tokens\`;`)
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
  	FOREIGN KEY (\`parent_id\`) REFERENCES \`payload_locked_documents\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`users_id\`) REFERENCES \`users\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`media_id\`) REFERENCES \`media\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`pages_id\`) REFERENCES \`pages\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`posts_id\`) REFERENCES \`posts\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`audit_logs_id\`) REFERENCES \`audit_logs\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`pending_approvals_id\`) REFERENCES \`pending_approvals\`(\`id\`) ON UPDATE no action ON DELETE cascade,
  	FOREIGN KEY (\`jobs_id\`) REFERENCES \`jobs\`(\`id\`) ON UPDATE no action ON DELETE cascade
  );
  `)
  await db.run(sql`INSERT INTO \`__new_payload_locked_documents_rels\`("id", "order", "parent_id", "path", "users_id", "media_id", "pages_id", "posts_id", "audit_logs_id", "pending_approvals_id", "jobs_id") SELECT "id", "order", "parent_id", "path", "users_id", "media_id", "pages_id", "posts_id", "audit_logs_id", "pending_approvals_id", "jobs_id" FROM \`payload_locked_documents_rels\`;`)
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
}
