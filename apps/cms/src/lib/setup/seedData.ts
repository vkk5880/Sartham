import type { Payload, PayloadRequest } from 'payload';
import { purgeGateway } from '@/hooks/purgeGateway';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import { getStorageEngineDriver, type StoredCustomSchema } from '@/lib/schemas/storageRegistry';
import { getArchetypeSeedPlan } from '@/lib/setup/archetypes';
import {
  SYMBOLIC_ADMIN_AUTHOR_REF,
  type ArchetypeSeedPlan,
  type SeedFormEntry,
  type SeedMenuItem,
  type SeedPageBlock,
  type SeedPuckData,
} from '@/lib/setup/archetypes/types';
import type { HeadlessSetupSummary, SetupArchetypeId, SetupPresetId } from '@/lib/setup/contracts';

/**
 * Atomic batch seeder. Every write for one archetype runs in a single DB transaction and a single
 * `trackActiveWriter()` scope, with `disableRevalidate` so no hook purges mid-seed. The one gateway
 * purge is sent strictly after commit. The seeder never creates users, the install marker or audit records.
 */

export const SETUP_QUIESCE_RETRY_AFTER_SECONDS = 30;
export const SETUP_GATEWAY_SYNC_KV_KEY = 'setup:gateway_sync_pending';
const SETUP_PURGE_REASON = 'setup_completed';

export interface SeededCounts {
  siteSettings: number;
  themeTokens: number;
  templateRoutes: number;
  forms: number;
  customSchemas: number;
  customEntries: number;
  tableRows: number;
  pages: number;
  posts: number;
  navigationMenus: number;
  header: number;
  footer: number;
}

export interface GatewaySyncState {
  pending: boolean;
  reason: string;
  attempts: number;
  lastError?: string;
  updatedAt: string;
}

export interface SeedArchetypeDataInput {
  payload: Payload;
  archetype: SetupArchetypeId;
  siteName: string;
  tagline?: string;
  siteUrl?: string;
  presetId?: SetupPresetId;
  /** Persisted superadmin id. When omitted the first superadmin in the DB is used. */
  adminUserId?: string | number;
  /** Shared request. When it carries a `transactionID` the seeder joins that transaction. */
  req?: PayloadRequest;
  /** Caller-owned drizzle transaction handle (shared with `publishSchema` and raw SQL). */
  txClient?: unknown;
  /** The caller already runs inside `trackActiveWriter()`. */
  reuseActiveWriterScope?: boolean;
  /** The caller dispatches the post-commit purge itself (the wizard orchestrator). */
  skipPostCommitPurge?: boolean;
}

export interface SeedArchetypeDataResult {
  archetype: SetupArchetypeId;
  presetId: string;
  seededCounts: SeededCounts;
  durationMs: number;
  headlessSummary?: HeadlessSetupSummary;
  gatewaySync?: GatewaySyncState;
}

export interface QuiesceHttpMapping {
  status: 503;
  retryAfterSeconds: number;
  error: string;
}

type Rec = Record<string, unknown>;
type Id = string | number;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** SQLite ids are numeric while some read hooks hand them out as strings. */
function normalizeId(payload: Payload, value: unknown): Id {
  if (typeof value === 'number') return value;
  const text = String(value);
  const numeric = (payload.db as { defaultIDType?: string }).defaultIDType === 'number';
  return numeric && /^\d{1,15}$/.test(text) ? Number(text) : text;
}

function seedContext(req: PayloadRequest): Rec {
  return {
    ...(req.context ?? {}),
    disableRevalidate: true,
    skipPurge: true,
    skipThemeTokensPurge: true,
  };
}

function emptyCounts(): SeededCounts {
  return {
    siteSettings: 0,
    themeTokens: 0,
    templateRoutes: 0,
    forms: 0,
    customSchemas: 0,
    customEntries: 0,
    tableRows: 0,
    pages: 0,
    posts: 0,
    navigationMenus: 0,
    header: 0,
    footer: 0,
  };
}

function lexicalMessage(text: string): Rec {
  return {
    root: {
      type: 'root',
      version: 1,
      direction: 'ltr',
      format: '',
      indent: 0,
      children: [
        {
          type: 'paragraph',
          version: 1,
          direction: 'ltr',
          format: '',
          indent: 0,
          textFormat: 0,
          children: [{ type: 'text', version: 1, text, format: 0, detail: 0, mode: 'normal', style: '' }],
        },
      ],
    },
  };
}

function toFormBuilderData(form: SeedFormEntry, adminEmail: string | undefined): Rec {
  const data: Rec = {
    title: form.title,
    fields: form.fields.map((field) => {
      const row: Rec = { blockType: field.type, name: field.name };
      if (field.label !== undefined) row.label = field.label;
      if (field.required !== undefined) row.required = field.required;
      if (field.width !== undefined) row.width = field.width;
      if (field.placeholder !== undefined) row.placeholder = field.placeholder;
      if (field.defaultValue !== undefined) row.defaultValue = field.defaultValue;
      if (field.options) row.options = field.options.map((o) => ({ label: o.label, value: o.value }));
      return row;
    }),
    submitButtonLabel: form.submitButtonLabel,
  };
  if (form.confirmation.type === 'redirect') {
    data.confirmationType = 'redirect';
    data.redirect = { url: form.confirmation.redirectUrl };
  } else {
    data.confirmationType = 'message';
    data.confirmationMessage = lexicalMessage(form.confirmation.message ?? 'Thank you.');
  }
  if (adminEmail && form.emails?.length) {
    data.emails = form.emails.map((email) => ({
      emailTo: adminEmail,
      subject: email.subject,
      ...(email.message ? { message: lexicalMessage(email.message) } : {}),
    }));
  }
  return data;
}

/** Replaces the symbolic `formKey` with the persisted `form` relation. */
function resolveFormRef(value: Rec, forms: ReadonlyMap<string, Id>): Rec {
  if (typeof value.formKey !== 'string') return value;
  const id = forms.get(value.formKey);
  if (id === undefined) throw new Error(`Seed references unknown form "${value.formKey}".`);
  const { formKey: _formKey, ...rest } = value;
  void _formKey;
  return { ...rest, form: id };
}

function resolveBlocks(blocks: readonly SeedPageBlock[], forms: ReadonlyMap<string, Id>): Rec[] {
  return blocks.map((block) => resolveFormRef({ ...block }, forms));
}

function resolvePuckData(data: SeedPuckData, forms: ReadonlyMap<string, Id>): Rec {
  return {
    root: data.root,
    zones: data.zones,
    content: data.content.map((item) => ({ type: item.type, props: resolveFormRef({ ...item.props }, forms) })),
  };
}

function resolveMenuItems(items: readonly SeedMenuItem[], pages: ReadonlyMap<string, Id>, depth = 1): Rec[] {
  return items.map((item) => {
    const out: Rec = { label: item.label, type: item.type };
    if (item.type === 'internal') {
      const key = item.pageKey ?? item.targetSlug;
      const id = key === undefined ? undefined : pages.get(key);
      if (id === undefined) throw new Error(`Seed menu item "${item.label}" references an unknown page.`);
      out.doc = { relationTo: item.targetCollection ?? 'pages', value: id };
    } else {
      out.url = item.url;
    }
    if (item.newTab !== undefined) out.newTab = item.newTab;
    if (item.children?.length) out[depth === 1 ? 'children' : 'subItems'] = resolveMenuItems(item.children, pages, depth + 1);
    return out;
  });
}

async function findOneId(payload: Payload, req: PayloadRequest, collection: string, where: Rec): Promise<Id | null> {
  const res = await payload.find({
    collection: collection as never,
    where: where as never,
    limit: 1,
    depth: 0,
    overrideAccess: true,
    draft: true,
    pagination: false,
    req,
  });
  const doc = res.docs[0] as unknown as Rec | undefined;
  return doc ? normalizeId(payload, doc.id) : null;
}

async function resolveAdminId(payload: Payload, req: PayloadRequest, adminUserId: Id | undefined): Promise<Id> {
  if (adminUserId !== undefined && adminUserId !== null && String(adminUserId) !== '') {
    return normalizeId(payload, adminUserId);
  }
  const id = await findOneId(payload, req, 'users', { roles: { contains: 'superadmin' } });
  if (id === null) throw new Error('Seeding requires an existing superadmin.');
  return id;
}

async function readAdminEmail(payload: Payload, req: PayloadRequest, adminId: Id): Promise<string | undefined> {
  try {
    const doc = (await payload.findByID({ collection: 'users', id: adminId, depth: 0, overrideAccess: true, req })) as unknown as Rec;
    return typeof doc.email === 'string' ? doc.email : undefined;
  } catch {
    return undefined;
  }
}

async function writePlan(
  payload: Payload,
  req: PayloadRequest,
  plan: ArchetypeSeedPlan,
  adminId: Id,
  txClient: unknown,
): Promise<SeededCounts> {
  const counts = emptyCounts();
  const context = seedContext(req);
  const common = { overrideAccess: true, depth: 0, req, context } as const;

  // 1. site-settings
  await payload.updateGlobal({
    slug: 'site-settings',
    data: {
      siteName: plan.siteSettings.siteName,
      tagline: plan.siteSettings.tagline,
      ...(plan.siteSettings.siteUrl ? { siteUrl: plan.siteSettings.siteUrl } : {}),
      seo: {
        titleTemplate: plan.siteSettings.seo.titleTemplate,
        defaultDescription: plan.siteSettings.seo.defaultDescription,
        ...(plan.siteSettings.seo.robotsDisallowPaths
          ? { robotsDisallowPaths: plan.siteSettings.seo.robotsDisallowPaths }
          : {}),
      },
    } as never,
    ...common,
  });
  counts.siteSettings = 1;

  // 2. theme-tokens
  await payload.updateGlobal({ slug: 'theme-tokens', data: plan.themeTokens as never, ...common });
  counts.themeTokens = 1;

  // 3. template-routes (upsert by routePattern)
  for (const route of plan.templateRoutes) {
    const existing = await findOneId(payload, req, 'template-routes', { routePattern: { equals: route.routePattern } });
    if (existing === null) {
      await payload.create({ collection: 'template-routes' as never, data: route as never, ...common });
    }
    counts.templateRoutes += 1;
  }

  // 4. forms (upsert by title)
  const adminEmail = plan.forms.some((f) => f.emails?.length) ? await readAdminEmail(payload, req, adminId) : undefined;
  const formIds = new Map<string, Id>();
  for (const form of plan.forms) {
    let id = await findOneId(payload, req, 'forms', { title: { equals: form.title } });
    if (id === null) {
      const doc = (await payload.create({
        collection: 'forms' as never,
        data: toFormBuilderData(form, adminEmail) as never,
        ...common,
      })) as unknown as Rec;
      id = normalizeId(payload, doc.id);
    }
    formIds.set(form.formKey, id);
    counts.forms += 1;
  }

  // 5. _custom_schemas plus storage provisioning
  const schemas = new Map<string, StoredCustomSchema>();
  for (const definition of plan.customSchemas) {
    const result = await publishSchema(payload, {
      definition,
      req,
      txClient,
      reuseActiveWriterScope: true,
      disableRevalidate: true,
      purgeReason: SETUP_PURGE_REASON,
    });
    schemas.set(definition.slug, result.schema);
    counts.customSchemas += 1;
  }

  // 6. custom_entries (jsonb, with the unique-key ledger) and ext_<slug> rows (table)
  const storageCtx = { payload, req, txClient };
  const writeEntry = async (schemaSlug: string, slug: string, status: string, data: Rec) => {
    const schema = schemas.get(schemaSlug);
    if (!schema) throw new Error(`Seed entry references unknown schema "${schemaSlug}".`);
    const driver = getStorageEngineDriver(schema.storageEngine);
    const existing = await driver.getEntry(storageCtx, schema, { by: 'slug', value: slug });
    if (!existing) await driver.createEntry(storageCtx, schema, { slug, status, data });
  };
  for (const entry of plan.customEntries) {
    await writeEntry(entry.schemaSlug, entry.slug, entry.status, entry.data);
    counts.customEntries += 1;
  }
  for (const row of plan.tableRows ?? []) {
    await writeEntry(row.schemaSlug, row.slug, row._status, row.data);
    counts.tableRows += 1;
  }

  // 7. pages (upsert by slug, blocks stored as JSON)
  const pageIds = new Map<string, Id>();
  for (const page of plan.pages) {
    let id = await findOneId(payload, req, 'pages', { slug: { equals: page.slug } });
    if (id === null) {
      const doc = (await payload.create({
        collection: 'pages',
        data: {
          title: page.title,
          slug: page.slug,
          blocks: resolveBlocks(page.blocks, formIds),
          puckData: resolvePuckData(page.puckData, formIds),
          _status: page._status,
        } as never,
        ...common,
      })) as unknown as Rec;
      id = normalizeId(payload, doc.id);
    }
    pageIds.set(page.pageKey, id);
    pageIds.set(page.slug, id);
    counts.pages += 1;
  }

  // 8. posts (upsert by slug, symbolic author resolved)
  for (const post of plan.posts) {
    const existing = await findOneId(payload, req, 'posts', { slug: { equals: post.slug } });
    if (existing === null) {
      const author = post.author === SYMBOLIC_ADMIN_AUTHOR_REF ? adminId : normalizeId(payload, post.author);
      await payload.create({
        collection: 'posts',
        data: { ...post, author } as never,
        ...common,
      });
    }
    counts.posts += 1;
  }

  // 9. navigation-menus (upsert by slug)
  const menuIds = new Map<string, Id>();
  for (const menu of plan.menus) {
    let id = await findOneId(payload, req, 'navigation-menus', { slug: { equals: menu.slug } });
    if (id === null) {
      const doc = (await payload.create({
        collection: 'navigation-menus' as never,
        data: { title: menu.title, slug: menu.slug, items: resolveMenuItems(menu.items, pageIds) } as never,
        ...common,
      })) as unknown as Rec;
      id = normalizeId(payload, doc.id);
    }
    menuIds.set(menu.slug, id);
    counts.navigationMenus += 1;
  }

  const menuRef = (slug: string | undefined): Id | undefined => {
    if (slug === undefined) return undefined;
    const id = menuIds.get(slug);
    if (id === undefined) throw new Error(`Seed references unknown menu "${slug}".`);
    return id;
  };

  // 10. header and footer
  await payload.updateGlobal({
    slug: 'header' as never,
    data: {
      siteTitle: plan.header.siteTitle,
      ...(plan.header.menu ? { menu: menuRef(plan.header.menu) } : {}),
      ...(plan.header.cta ? { cta: plan.header.cta } : {}),
    } as never,
    ...common,
  });
  counts.header = 1;
  await payload.updateGlobal({
    slug: 'footer' as never,
    data: {
      ...(plan.footer.primaryMenu ? { primaryMenu: menuRef(plan.footer.primaryMenu) } : {}),
      ...(plan.footer.secondaryMenu ? { secondaryMenu: menuRef(plan.footer.secondaryMenu) } : {}),
      ...(plan.footer.copyright ? { copyright: plan.footer.copyright } : {}),
      ...(plan.footer.socialLinks ? { socialLinks: plan.footer.socialLinks } : {}),
    } as never,
    ...common,
  });
  counts.footer = 1;

  return counts;
}

/**
 * Seeds one archetype. Standalone it opens its own transaction and writer scope. Called by the
 * orchestrator with `req`, `txClient` and `reuseActiveWriterScope` it joins theirs.
 */
export async function seedArchetypeData(input: SeedArchetypeDataInput): Promise<SeedArchetypeDataResult> {
  const started = Date.now();
  const { payload } = input;
  const plan = getArchetypeSeedPlan(input.archetype, {
    siteName: input.siteName,
    tagline: input.tagline,
    siteUrl: input.siteUrl,
    presetId: input.presetId,
  });

  const body = async (): Promise<SeededCounts> => {
    const callerTx = input.req?.transactionID;
    if (callerTx !== undefined && callerTx !== null) {
      const adminId = await resolveAdminId(payload, input.req as PayloadRequest, input.adminUserId);
      return writePlan(payload, input.req as PayloadRequest, plan, adminId, input.txClient);
    }
    const txId = await payload.db.beginTransaction();
    const req = {
      ...(input.req ?? {}),
      payload,
      transactionID: txId ?? undefined,
      context: { ...(input.req?.context ?? {}) },
    } as unknown as PayloadRequest;
    try {
      const adminId = await resolveAdminId(payload, req, input.adminUserId);
      const counts = await writePlan(payload, req, plan, adminId, input.txClient);
      if (txId !== null && txId !== undefined) await payload.db.commitTransaction(txId);
      return counts;
    } catch (error) {
      if (txId !== null && txId !== undefined) await payload.db.rollbackTransaction(txId).catch(() => undefined);
      throw error;
    }
  };

  const seededCounts = input.reuseActiveWriterScope ? await body() : await trackActiveWriter(body);
  const result: SeedArchetypeDataResult = {
    archetype: plan.archetype,
    presetId: plan.themeTokens.presetId,
    seededCounts,
    durationMs: Date.now() - started,
    ...(plan.headlessSummary ? { headlessSummary: plan.headlessSummary } : {}),
  };
  // Strictly after commit. A caller-owned transaction has not committed yet, so it purges itself.
  const ownsCommit = input.req?.transactionID === undefined || input.req?.transactionID === null;
  if (!input.skipPostCommitPurge && ownsCommit) {
    result.gatewaySync = await dispatchSetupCompletedGatewayPurge(payload);
  }
  return result;
}

async function writeGatewaySyncState(payload: Payload, state: GatewaySyncState): Promise<void> {
  await payload.kv.set(SETUP_GATEWAY_SYNC_KV_KEY, state as never);
}

/**
 * Sends the single `setup_completed` purge with `reloadRoutes: true`. A gateway outage never throws:
 * it stores `setup:gateway_sync_pending` so `retryPendingGatewaySync` can finish the sync later.
 */
export async function dispatchSetupCompletedGatewayPurge(payload: Payload): Promise<GatewaySyncState> {
  const previous = await getPendingGatewaySyncState(payload).catch(() => null);
  const attempts = (previous?.attempts ?? 0) + 1;
  const now = new Date().toISOString();
  let ok = false;
  let lastError: string | undefined;
  try {
    const result = await purgeGateway({ mode: 'version_bump', paths: [], reason: SETUP_PURGE_REASON, reloadRoutes: true });
    // An unconfigured gateway (local development) has nothing to sync.
    ok = result.ok || result.skipped === 'gateway_unconfigured';
    if (!ok) lastError = result.timedOut ? 'timeout' : result.error ?? 'gateway_purge_failed';
  } catch (error) {
    lastError = error instanceof Error ? error.message : 'gateway_purge_failed';
  }
  const state: GatewaySyncState = { pending: !ok, reason: SETUP_PURGE_REASON, attempts, updatedAt: now, ...(lastError ? { lastError } : {}) };
  if (ok) {
    if (previous) await payload.kv.delete(SETUP_GATEWAY_SYNC_KV_KEY).catch(() => undefined);
  } else {
    try {
      await writeGatewaySyncState(payload, state);
    } catch (error) {
      console.error(
        JSON.stringify({ level: 'error', event: 'setup_gateway_sync_store_failed', error: error instanceof Error ? error.message : 'unknown' }),
      );
    }
  }
  return state;
}

export async function getPendingGatewaySyncState(payload: Payload): Promise<GatewaySyncState | null> {
  const raw = (await payload.kv.get(SETUP_GATEWAY_SYNC_KV_KEY)) as unknown;
  if (!isRec(raw) || raw.pending !== true) return null;
  return {
    pending: true,
    reason: typeof raw.reason === 'string' ? raw.reason : SETUP_PURGE_REASON,
    attempts: typeof raw.attempts === 'number' ? raw.attempts : 0,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
    ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
  };
}

/** Retries a stored post-commit purge. Returns `null` when nothing is pending. */
export async function retryPendingGatewaySync(payload: Payload): Promise<GatewaySyncState | null> {
  const pending = await getPendingGatewaySyncState(payload);
  if (!pending) return null;
  return dispatchSetupCompletedGatewayPurge(payload);
}

/** `QuiescingError` and `NonPrimaryWriterError` map to `503` with `Retry-After: 30`. Anything else is `null`. */
export function mapQuiescingErrorToHttpResponse(error: unknown): QuiesceHttpMapping | null {
  if (error instanceof QuiescingError || error instanceof NonPrimaryWriterError) {
    return { status: 503, retryAfterSeconds: SETUP_QUIESCE_RETRY_AFTER_SECONDS, error: 'Service is temporarily unavailable. Retry shortly.' };
  }
  return null;
}

