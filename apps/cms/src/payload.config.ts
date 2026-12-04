import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildConfig } from 'payload';
import type { Config } from 'payload';
import { AuditLogs } from '@/collections/AuditLogs';
import { CustomEntries } from '@/collections/CustomEntries';
import { CustomEntryUniqueKeys } from '@/collections/CustomEntryUniqueKeys';
import { CustomSchemas } from '@/collections/CustomSchemas';
import { Jobs } from '@/collections/Jobs';
import { Media } from '@/collections/Media';
import { PendingApprovals } from '@/collections/PendingApprovals';
import { PluginRecords } from '@/collections/PluginRecords';
import { Pages } from '@/collections/Pages';
import { Posts } from '@/collections/Posts';
import { TemplateRoutes } from '@/collections/TemplateRoutes';
import { Users } from '@/collections/Users';
import { redirectsPlugin } from '@payloadcms/plugin-redirects';
import { createCmsFormsPlugin } from '@/features/forms/plugin';
import { registerMigratorJobHandler } from '@/features/migrator/jobRunner';
import { createPayloadEmailAdapter, registerDefaultEmailDrivers } from '@/features/paywalls/emailAdapter';
import { registerEmailJobHandler } from '@/features/paywalls/emailOutbox';
import { BillingEvents, BillingSettings, EmailSettings, SubscriptionTiers, Subscriptions } from '@/features/paywalls/collections';
import { Footer, Header, NavigationMenus } from '@/features/menus/collection';
import { SeoSettings, createCmsSeoPlugin } from '@/features/seo/plugin';
import { createInlineVisualEditorPlugin } from '@/features/inline-editor/plugin';
import { createCmsPuckPlugin } from '@/features/puck/plugin';
import { createLexicalEditor } from '@/fields/lexicalEditor';
import { getDatabaseAdapter, runDatabasePreflight } from '@/db';
import { createMcpPlugin } from '@/lib/ai/mcpPlugin';
import { bootTrustedPlugins } from '@/lib/plugins/bootPlugins';
import { registerAiBatchJobHandler } from '@/mastra/aiBatchJob';
import { startAiBatchWorker } from '@/mastra/aiBatchWorker';
import { wireBackupScheduleOnInit } from '@/lib/backups/scheduleStore';
import { AISettings } from '@/globals/AISettings';
import { SiteSettings } from '@/globals/SiteSettings';
import { SystemSettings } from '@/globals/SystemSettings';
import { ThemeTokens } from '@/globals/ThemeTokens';
import { isEditorOrAdmin } from '@/lib/auth/access';
import { registerBuiltInThemeManifest } from '@/lib/themes/scanner';
import { editorialNewsroomManifest } from '@/themes/editorial-newsroom/theme.manifest';
import {
  applyPayloadLifecycleHooks,
  registerGracefulShutdownHandlers,
  wrapPayloadDbWithQuiesceAdmission,
  wrapPayloadLocalWriteMethods,
} from '@/lib/lifecycle/quiesce';

const MIN_SECRET_LENGTH = 32;
// Deterministic bootstrap value for local development and tests only. Never used in production.
const NON_PRODUCTION_FALLBACK_SECRET = 'sartham-local-dev-payload-secret-not-for-production';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolvePayloadSecret(): string {
  const secret = process.env.PAYLOAD_SECRET?.trim() ?? '';
  const isProduction = process.env.NODE_ENV === 'production';

  if (!secret) {
    if (isProduction) {
      throw new Error('[PAYLOAD CONFIG ERROR] PAYLOAD_SECRET is required in production.');
    }
    return NON_PRODUCTION_FALLBACK_SECRET;
  }
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error(
      `[PAYLOAD CONFIG ERROR] PAYLOAD_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`,
    );
  }
  return secret;
}

/** Runtime-only storage preflight. Skipped while `next build` evaluates the config. */
export async function onInitDatabasePreflight(): Promise<void> {
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  runDatabasePreflight();
}

/** Runtime init: storage preflight, writer admission wrapping, and the one `SIGTERM` drain handler. */
export async function onInitLifecycle(args?: { payload?: unknown }): Promise<void> {
  registerBuiltInThemeManifest(editorialNewsroomManifest);
  await onInitDatabasePreflight();
  if (process.env.NEXT_PHASE === 'phase-production-build') return;
  const payload = args?.payload as { db?: object } | undefined;
  if (payload) {
    if (payload.db) wrapPayloadDbWithQuiesceAdmission(payload.db);
    wrapPayloadLocalWriteMethods(payload);
  }
  // Vitest must never get a process-level signal handler that exits the runner.
  if (!process.env.VITEST) registerGracefulShutdownHandlers();
}

export function getBasePayloadConfig(): Pick<Config, 'db' | 'defaultDepth' | 'editor' | 'email' | 'maxDepth' | 'onInit' | 'secret' | 'sharp' | 'typescript'> {
  return {
    db: getDatabaseAdapter(),
    editor: createLexicalEditor(),
    email: createPayloadEmailAdapter(),
    onInit: async (payload) => {
      await onInitLifecycle({ payload });
      // Built-in email drivers are lazy and need no credentials at boot. No payment driver is pre-registered.
      registerDefaultEmailDrivers();
      registerEmailJobHandler({ payload: payload as never });
      // V2-M3: the WordPress importer claims 'import' jobs through the leased runner.
      registerMigratorJobHandler({ payload: payload as never });
      // V2-M2: Mastra workflows run as leased 'ai_batch' jobs.
      registerAiBatchJobHandler(payload);
      // V1-M4: fail exhausted backup jobs, enqueue a due schedule slot, start the single schedule timer.
      if (process.env.NEXT_PHASE !== 'phase-production-build') {
        await wireBackupScheduleOnInit(payload);
        // V2-M1: load enabled trusted plugins. Never throws.
        await bootTrustedPlugins(payload);
        // V2-M2: claim and run queued 'ai_batch' jobs (single unref'd timer per process).
        startAiBatchWorker(payload);
      }
    },
    secret: resolvePayloadSecret(),
    sharp,
    // V2-M8: relationships populate one level by default; `maxDepth` bounds client-supplied `depth`.
    defaultDepth: 1,
    maxDepth: 5,
    typescript: { outputFile: path.resolve(dirname, 'payload-types.ts') },
  };
}

/** The seven V1-M1 core collections. Later milestones append their own. */
export const CORE_COLLECTIONS = [Users, Media, Pages, Posts, AuditLogs, PendingApprovals, Jobs, TemplateRoutes];

/** V1-M3 first-party collections. Plugin collections (forms, form-submissions) come from their plugins. */
export const M3_COLLECTIONS = [NavigationMenus, SubscriptionTiers, Subscriptions, BillingEvents];

/** V1-M4 Door 1 collections. Registration does not mount any admin route (see `MOUNTED_ADMIN_ROUTES`). */
export const M4_COLLECTIONS = [CustomSchemas, CustomEntries, CustomEntryUniqueKeys, PluginRecords];

export default buildConfig({
  ...getBasePayloadConfig(),
  // Payload anonymous usage telemetry is off: no outbound phone-home from a self-hosted install.
  telemetry: false,
  admin: {
    user: Users.slug,
    components: {
      Nav: '@/components/admin-shell/AdminSidebar#AdminSidebar',
      graphics: {
        Logo: '@/components/admin-shell/AdminGraphics#AdminLogo',
        Icon: '@/components/admin-shell/AdminGraphics#AdminIcon',
      },
      actions: ['@/components/admin-shell/TopUtilityBar#TopUtilityBar'],
      views: {
        dashboard: {
          Component: '@/components/admin-shell/DashboardView#DashboardView',
        },
      },
    },
  },
  collections: applyPayloadLifecycleHooks([...CORE_COLLECTIONS, ...M3_COLLECTIONS, ...M4_COLLECTIONS]),
  globals: [ThemeTokens, SiteSettings, SystemSettings, Header, Footer, SeoSettings, BillingSettings, EmailSettings, AISettings],
  plugins: [createCmsPuckPlugin(), createInlineVisualEditorPlugin(), createCmsFormsPlugin(),
    createCmsSeoPlugin(),
    // V2-M2: provides the payload-mcp-api-keys collection used by /api/mcp.
    createMcpPlugin(),
    // V2-M3: legacy WordPress permalinks become 301/302 rules. Public read, writes limited to editors and admins.
    redirectsPlugin({
      collections: ['pages', 'posts'],
      redirectTypes: ['301', '302'],
      overrides: {
        access: { read: () => true, create: isEditorOrAdmin, update: isEditorOrAdmin, delete: isEditorOrAdmin },
      },
    }),
  ],
});
