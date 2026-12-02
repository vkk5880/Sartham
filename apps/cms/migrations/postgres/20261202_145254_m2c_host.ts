import { MigrateUpArgs, MigrateDownArgs, sql } from '@payloadcms/db-postgres'

export async function up({ db, payload, req }: MigrateUpArgs): Promise<void> {
  await db.execute(sql`
  CREATE TYPE "public"."enum_template_routes_cache_mode" AS ENUM('public_cached', 'complete_ssr', 'always_bypass');
  CREATE TYPE "public"."enum_theme_tokens_typography_typeset_size" AS ENUM('sm', 'base', 'lg');
  CREATE TYPE "public"."enum_theme_tokens_typography_typeset_leading" AS ENUM('snug', 'normal', 'relaxed');
  CREATE TYPE "public"."enum_theme_tokens_layout_settings_color_scheme" AS ENUM('auto', 'light', 'dark');
  CREATE TYPE "public"."enum_theme_tokens_layout_settings_navigation_layout" AS ENUM('inline', 'stacked', 'centered');
  CREATE TYPE "public"."enum_theme_tokens_layout_settings_feed_layout" AS ENUM('magazine', 'grid', 'list');
  CREATE TYPE "public"."enum_theme_tokens_layout_settings_post_layout" AS ENUM('post-banner', 'post-classic', 'post-simple');
  CREATE TYPE "public"."enum_theme_tokens_layout_settings_layout_width" AS ENUM('boxed', 'wide', 'full');
  CREATE TABLE "template_routes" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"route_pattern" varchar NOT NULL,
  	"cache_mode" "enum_template_routes_cache_mode" DEFAULT 'public_cached',
  	"ttl_seconds" numeric DEFAULT 86400,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
  );
  
  CREATE TABLE "puck_templates" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"name" varchar NOT NULL,
  	"description" varchar,
  	"category" varchar,
  	"content" jsonb NOT NULL,
  	"thumbnail" varchar,
  	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
  );
  
  CREATE TABLE "theme_tokens" (
  	"id" serial PRIMARY KEY NOT NULL,
  	"active_theme_slug" varchar DEFAULT 'default' NOT NULL,
  	"active_theme_version" varchar DEFAULT '1.0.0',
  	"active_theme_revision" varchar DEFAULT '',
  	"preset_id" varchar DEFAULT 'newsroom-classic' NOT NULL,
  	"light_tokens" jsonb DEFAULT '{"background":"oklch(0.995 0 0)","foreground":"oklch(0.2 0.01 260)","card":"oklch(1 0 0)","cardForeground":"oklch(0.2 0.01 260)","popover":"oklch(1 0 0)","popoverForeground":"oklch(0.2 0.01 260)","primary":"oklch(0.45 0.15 255)","primaryForeground":"oklch(0.985 0 0)","secondary":"oklch(0.96 0.005 260)","secondaryForeground":"oklch(0.25 0.01 260)","muted":"oklch(0.96 0.005 260)","mutedForeground":"oklch(0.5 0.01 260)","accent":"oklch(0.94 0.02 255)","accentForeground":"oklch(0.3 0.08 255)","destructive":"oklch(0.577 0.245 27.325)","destructiveForeground":"oklch(0.985 0 0)","border":"oklch(0.9 0.005 260)","input":"oklch(0.9 0.005 260)","ring":"oklch(0.55 0.15 255)"}'::jsonb,
  	"dark_tokens" jsonb DEFAULT '{"background":"oklch(0.17 0.01 260)","foreground":"oklch(0.96 0.005 260)","card":"oklch(0.21 0.01 260)","cardForeground":"oklch(0.96 0.005 260)","popover":"oklch(0.21 0.01 260)","popoverForeground":"oklch(0.96 0.005 260)","primary":"oklch(0.7 0.13 255)","primaryForeground":"oklch(0.17 0.01 260)","secondary":"oklch(0.27 0.01 260)","secondaryForeground":"oklch(0.96 0.005 260)","muted":"oklch(0.27 0.01 260)","mutedForeground":"oklch(0.7 0.01 260)","accent":"oklch(0.3 0.04 255)","accentForeground":"oklch(0.95 0.01 255)","destructive":"oklch(0.704 0.191 22.216)","destructiveForeground":"oklch(0.985 0 0)","border":"oklch(0.3 0.01 260)","input":"oklch(0.3 0.01 260)","ring":"oklch(0.6 0.12 255)"}'::jsonb,
  	"radius" numeric DEFAULT 0.625,
  	"typography_heading_font" varchar DEFAULT 'Newsreader',
  	"typography_body_font" varchar DEFAULT 'Inter',
  	"typography_typeset_size" "enum_theme_tokens_typography_typeset_size" DEFAULT 'base',
  	"typography_typeset_leading" "enum_theme_tokens_typography_typeset_leading" DEFAULT 'normal',
  	"layout_settings_color_scheme" "enum_theme_tokens_layout_settings_color_scheme" DEFAULT 'auto',
  	"layout_settings_navigation_layout" "enum_theme_tokens_layout_settings_navigation_layout" DEFAULT 'inline',
  	"layout_settings_feed_layout" "enum_theme_tokens_layout_settings_feed_layout" DEFAULT 'magazine',
  	"layout_settings_post_layout" "enum_theme_tokens_layout_settings_post_layout" DEFAULT 'post-classic',
  	"layout_settings_layout_width" "enum_theme_tokens_layout_settings_layout_width" DEFAULT 'boxed',
  	"layout_settings_show_reading_progress" boolean DEFAULT false,
  	"custom_settings" jsonb DEFAULT '{}'::jsonb,
  	"approved_theme_bundles" jsonb DEFAULT '[]'::jsonb,
  	"updated_at" timestamp(3) with time zone,
  	"created_at" timestamp(3) with time zone
  );
  
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "template_routes_id" integer;
  ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "puck_templates_id" integer;
  CREATE UNIQUE INDEX "template_routes_route_pattern_idx" ON "template_routes" USING btree ("route_pattern");
  CREATE INDEX "template_routes_updated_at_idx" ON "template_routes" USING btree ("updated_at");
  CREATE INDEX "template_routes_created_at_idx" ON "template_routes" USING btree ("created_at");
  CREATE INDEX "puck_templates_updated_at_idx" ON "puck_templates" USING btree ("updated_at");
  CREATE INDEX "puck_templates_created_at_idx" ON "puck_templates" USING btree ("created_at");
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_template_routes_fk" FOREIGN KEY ("template_routes_id") REFERENCES "public"."template_routes"("id") ON DELETE cascade ON UPDATE no action;
  ALTER TABLE "payload_locked_documents_rels" ADD CONSTRAINT "payload_locked_documents_rels_puck_templates_fk" FOREIGN KEY ("puck_templates_id") REFERENCES "public"."puck_templates"("id") ON DELETE cascade ON UPDATE no action;
  CREATE INDEX "payload_locked_documents_rels_template_routes_id_idx" ON "payload_locked_documents_rels" USING btree ("template_routes_id");
  CREATE INDEX "payload_locked_documents_rels_puck_templates_id_idx" ON "payload_locked_documents_rels" USING btree ("puck_templates_id");`)
}

export async function down({ db, payload, req }: MigrateDownArgs): Promise<void> {
  await db.execute(sql`
   ALTER TABLE "template_routes" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "puck_templates" DISABLE ROW LEVEL SECURITY;
  ALTER TABLE "theme_tokens" DISABLE ROW LEVEL SECURITY;
  DROP TABLE "template_routes" CASCADE;
  DROP TABLE "puck_templates" CASCADE;
  DROP TABLE "theme_tokens" CASCADE;
  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT "payload_locked_documents_rels_template_routes_fk";
  
  ALTER TABLE "payload_locked_documents_rels" DROP CONSTRAINT "payload_locked_documents_rels_puck_templates_fk";
  
  DROP INDEX "payload_locked_documents_rels_template_routes_id_idx";
  DROP INDEX "payload_locked_documents_rels_puck_templates_id_idx";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "template_routes_id";
  ALTER TABLE "payload_locked_documents_rels" DROP COLUMN "puck_templates_id";
  DROP TYPE "public"."enum_template_routes_cache_mode";
  DROP TYPE "public"."enum_theme_tokens_typography_typeset_size";
  DROP TYPE "public"."enum_theme_tokens_typography_typeset_leading";
  DROP TYPE "public"."enum_theme_tokens_layout_settings_color_scheme";
  DROP TYPE "public"."enum_theme_tokens_layout_settings_navigation_layout";
  DROP TYPE "public"."enum_theme_tokens_layout_settings_feed_layout";
  DROP TYPE "public"."enum_theme_tokens_layout_settings_post_layout";
  DROP TYPE "public"."enum_theme_tokens_layout_settings_layout_width";`)
}
