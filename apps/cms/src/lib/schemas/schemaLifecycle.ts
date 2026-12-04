import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Payload, PayloadRequest } from 'payload';
import {
  CustomSchemaDefinitionSchema,
  LocaleCodeSchema,
  SupportedLocalesSchema,
  type CustomSchemaDefinition,
} from '@sartham/sdk/schemas/customEntryContracts';
import { CUSTOM_SCHEMAS_SLUG, assertPluginBoundary } from '@/collections/CustomSchemas';
import { schedulePostCommitPurge } from '@/lib/cache/purge';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { getCmsDataDir } from '@/lib/paths';
import { getDynamicTableName, quoteSqlIdentifier } from '@/lib/schemas/ddl';
import {
  executeRawSql,
  getActiveSqlDialect,
  introspectTableColumns,
  introspectTableExists,
} from '@/lib/schemas/migrationRunner';
import {
  StorageConflictError,
  UnregisteredStorageEngineError,
  getStorageEngineDriver,
  type StorageContext,
  type StoredCustomSchema,
} from '@/lib/schemas/storageRegistry';
import { invalidateSchemaCache } from '@/lib/schemas/validator';

/**
 * The only trusted writer of `_custom_schemas`. Every mutation runs inside `trackActiveWriter`,
 * holds a per-schema lock, checks `expectedSchemaVersion`, and runs storage DDL atomically:
 * one transaction on PostgreSQL, a staged `payload_kv` marker on SQLite.
 */

export const SCHEMA_STAGING_PREFIX = 'schema_staging:';
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 60_000;
const LOCK_RETRY_MS = 20;

export class SchemaLifecycleError extends Error {
  readonly status: number;
  readonly currentSchemaVersion?: number;
  readonly issues?: unknown;
  constructor(status: number, message: string, extra: { currentSchemaVersion?: number; issues?: unknown } = {}) {
    super(message);
    this.name = 'SchemaLifecycleError';
    this.status = status;
    this.currentSchemaVersion = extra.currentSchemaVersion;
    this.issues = extra.issues;
  }
}

export interface LifecycleOptions {
  req?: PayloadRequest;
  /** Caller-owned drizzle transaction. DDL and metadata then share it (PostgreSQL only). */
  txClient?: unknown;
  /** The caller already holds a writer slot (for example a route inside `trackActiveWriter`). */
  reuseActiveWriterScope?: boolean;
  disableRevalidate?: boolean;
  /** Purge reason. Defaults to `schema_published`, `schema_evolved` or `schema_archived`. */
  purgeReason?: string;
}

export interface PublishSchemaInput extends LifecycleOptions {
  definition: unknown;
  expectedSchemaVersion?: number;
}

export interface ArchiveSchemaInput extends LifecycleOptions {
  slug: string;
  expectedSchemaVersion?: number;
}

export interface SchemaLifecycleResult {
  schema: StoredCustomSchema;
  created: boolean;
  unchanged: boolean;
  storage: { engine: string; statements: string[] };
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

const mutexes = new Map<string, Promise<void>>();

async function withProcessMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = mutexes.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  mutexes.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (mutexes.get(key) === tail) mutexes.delete(key);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exclusive `wx` lock file next to the database, so separate processes serialize too. */
async function withSqliteLockFile<T>(slug: string, fn: () => Promise<T>): Promise<T> {
  const dir = getCmsDataDir();
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = path.join(dir, `.schema-lifecycle-${slug}.lock`);
  const token = randomUUID();
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ token, pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lockPath);
      } catch {
        // raced with the holder releasing it
      }
      if (Date.now() >= deadline) throw new SchemaLifecycleError(409, `Schema "${slug}" is locked by another writer.`);
      await sleep(LOCK_RETRY_MS);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token?: string };
      if (current.token === token) fs.unlinkSync(lockPath);
    } catch {
      // already removed
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toStored(doc: Record<string, unknown>): StoredCustomSchema {
  const defaultLocale = LocaleCodeSchema.safeParse(doc.defaultLocale);
  const supportedLocales = SupportedLocalesSchema.safeParse(doc.supportedLocales);
  return {
    ...(defaultLocale.success ? { defaultLocale: defaultLocale.data } : {}),
    ...(supportedLocales.success ? { supportedLocales: supportedLocales.data } : {}),
    id: doc.id as string | number,
    slug: String(doc.slug),
    label: doc.label as string | undefined,
    singularLabel: (doc.singularLabel as string | null | undefined) ?? null,
    description: (doc.description as string | null | undefined) ?? undefined,
    storageEngine: String(doc.storageEngine ?? 'jsonb'),
    ownerKind: doc.ownerKind as string | undefined,
    ownerId: (doc.ownerId as string | null | undefined) ?? null,
    fields: (Array.isArray(doc.fields) ? doc.fields : []) as StoredCustomSchema['fields'],
    rbacRules: doc.rbacRules,
    indexes: (doc.indexes as StoredCustomSchema['indexes']) ?? null,
    status: String(doc.status ?? 'draft'),
    schemaVersion: Number(doc.schemaVersion ?? 1),
    puckTemplateSlug: (doc.puckTemplateSlug as string | null | undefined) ?? null,
    liveSlotTemplate: (doc.liveSlotTemplate as string | null | undefined) ?? null,
    updatedAt: doc.updatedAt as string | undefined,
  };
}

export async function findSchemaBySlug(payload: Payload, slug: string, req?: PayloadRequest): Promise<StoredCustomSchema | null> {
  const res = await payload.find({
    collection: CUSTOM_SCHEMAS_SLUG as never,
    where: { slug: { equals: slug } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
    ...(req ? { req } : {}),
  });
  const doc = res.docs[0] as unknown as Record<string, unknown> | undefined;
  return doc ? toStored(doc) : null;
}

function parseDefinition(input: unknown): CustomSchemaDefinition {
  const raw = { ...((input ?? {}) as Record<string, unknown>), status: 'published' };
  const parsed = CustomSchemaDefinitionSchema.safeParse(raw);
  if (!parsed.success) throw new SchemaLifecycleError(400, 'Invalid schema blueprint.', { issues: parsed.error.issues });
  return parsed.data;
}

function definitionData(def: CustomSchemaDefinition): Record<string, unknown> {
  return {
    slug: def.slug,
    label: def.label,
    singularLabel: def.singularLabel ?? null,
    description: def.description,
    storageEngine: def.storageEngine,
    ownerKind: def.ownerKind,
    ownerId: def.ownerId,
    fields: def.fields,
    rbacRules: def.rbacRules,
    indexes: def.indexes,
    puckTemplateSlug: def.puckTemplateSlug,
    liveSlotTemplate: def.liveSlotTemplate,
    status: def.status,
    ...(def.defaultLocale !== undefined ? { defaultLocale: def.defaultLocale } : {}),
    ...(def.supportedLocales !== undefined ? { supportedLocales: def.supportedLocales } : {}),
  };
}

const canonical = (v: unknown) => JSON.stringify(v ?? null);

function sameDefinition(existing: StoredCustomSchema, def: CustomSchemaDefinition): boolean {
  return (
    existing.status === def.status &&
    canonical(existing.fields) === canonical(def.fields) &&
    canonical(existing.rbacRules) === canonical(def.rbacRules) &&
    (existing.description ?? '') === (def.description ?? '') &&
    canonical(existing.indexes ?? null) === canonical(def.indexes ?? null) &&
    (existing.label ?? '') === (def.label ?? '') &&
    (existing.singularLabel ?? '') === (def.singularLabel ?? '') &&
    (existing.puckTemplateSlug ?? null) === (def.puckTemplateSlug ?? null) &&
    (existing.liveSlotTemplate ?? null) === (def.liveSlotTemplate ?? null) &&
    // A definition without locale keys leaves the stored ones untouched, so only compare what it carries.
    (def.defaultLocale === undefined || existing.defaultLocale === def.defaultLocale) &&
    (def.supportedLocales === undefined || canonical(existing.supportedLocales) === canonical(def.supportedLocales))
  );
}

function asLifecycleError(error: unknown): unknown {
  if (error instanceof SchemaLifecycleError) return error;
  if (error instanceof UnregisteredStorageEngineError) return new SchemaLifecycleError(400, error.message);
  if (error instanceof StorageConflictError) return new SchemaLifecycleError(409, error.message);
  const status = (error as { status?: unknown })?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return new SchemaLifecycleError(status, (error as Error).message);
  }
  return error;
}

function lifecycleContext(options: LifecycleOptions): Record<string, unknown> {
  return {
    ...(options.req?.context ?? {}),
    viaSchemaLifecycle: true,
    // The lifecycle sends its own single purge after commit.
    skipPurge: true,
    ...(options.disableRevalidate ? { disableRevalidate: true } : {}),
  };
}

function afterCommit(payload: Payload, schema: StoredCustomSchema, reason: string, options: LifecycleOptions): void {
  invalidateSchemaCache(schema.id);
  invalidateSchemaCache(schema.slug);
  if (options.disableRevalidate || options.req?.context?.disableRevalidate === true) return;
  const actor = (options.req?.user as { id?: string | number } | undefined)?.id;
  schedulePostCommitPurge({
    // Forward the caller's transaction so the purge waits for its commit.
    req: {
      payload,
      context: {},
      ...(options.req?.transactionID !== undefined && options.req?.transactionID !== null ? { transactionID: options.req.transactionID } : {}),
    } as unknown as PayloadRequest,
    mode: 'version_bump',
    paths: [],
    reason,
    actorId: actor === undefined ? undefined : String(actor),
  });
}

async function verifyTableStorage(payload: Payload, schema: { slug: string; fields: readonly { name: string }[] }, ctx: StorageContext): Promise<boolean> {
  const table = getDynamicTableName(schema.slug);
  if (!(await introspectTableExists(payload, table, { req: ctx.req, txClient: ctx.txClient }))) return false;
  const cols = new Set(await introspectTableColumns(payload, table, { req: ctx.req, txClient: ctx.txClient }));
  return schema.fields.every((f) => cols.has(f.name));
}

// ---------------------------------------------------------------------------
// Staging markers (SQLite)
// ---------------------------------------------------------------------------

interface StagingMarker {
  slug: string;
  definition: CustomSchemaDefinition;
  existingId?: string | number;
  token: string;
  stagedAt: string;
}

async function setMarker(payload: Payload, marker: StagingMarker): Promise<void> {
  await payload.kv.set(`${SCHEMA_STAGING_PREFIX}${marker.slug}`, marker as never);
}

async function clearMarker(payload: Payload, slug: string): Promise<void> {
  await payload.kv.delete(`${SCHEMA_STAGING_PREFIX}${slug}`);
}

// ---------------------------------------------------------------------------
// Core revision apply
// ---------------------------------------------------------------------------

async function writeMetadata(
  payload: Payload,
  def: CustomSchemaDefinition,
  existing: StoredCustomSchema | null,
  req: PayloadRequest | undefined,
  options: LifecycleOptions,
): Promise<StoredCustomSchema> {
  const context = lifecycleContext(options);
  const data = definitionData(def);
  const doc = existing
    ? await payload.update({
        collection: CUSTOM_SCHEMAS_SLUG as never,
        id: existing.id,
        data: { ...data, slug: undefined, storageEngine: undefined, ownerKind: undefined, ownerId: undefined } as never,
        overrideAccess: true,
        depth: 0,
        context,
        ...(req ? { req } : {}),
      })
    : await payload.create({
        collection: CUSTOM_SCHEMAS_SLUG as never,
        data: data as never,
        overrideAccess: true,
        depth: 0,
        context,
        ...(req ? { req } : {}),
      });
  return toStored(doc as unknown as Record<string, unknown>);
}

async function applyRevision(
  payload: Payload,
  def: CustomSchemaDefinition,
  options: LifecycleOptions & { expectedSchemaVersion?: number; requireExisting?: boolean },
): Promise<SchemaLifecycleResult> {
  const driver = getStorageEngineDriver(def.storageEngine);
  const dialect = getActiveSqlDialect(payload);
  const existing = await findSchemaBySlug(payload, def.slug, options.req);

  if (options.requireExisting && !existing) throw new SchemaLifecycleError(404, `Schema "${def.slug}" does not exist.`);
  if (existing) {
    if (options.expectedSchemaVersion !== undefined && options.expectedSchemaVersion !== existing.schemaVersion) {
      throw new SchemaLifecycleError(409, `Schema "${def.slug}" has changed (version ${existing.schemaVersion}).`, {
        currentSchemaVersion: existing.schemaVersion,
      });
    }
    if (existing.storageEngine !== def.storageEngine) {
      throw new SchemaLifecycleError(409, `The storage engine of "${def.slug}" cannot change.`, { currentSchemaVersion: existing.schemaVersion });
    }
    if ((existing.ownerKind ?? 'user') !== def.ownerKind || (existing.ownerId ?? undefined) !== (def.ownerId ?? undefined)) {
      throw new SchemaLifecycleError(409, `Schema "${def.slug}" belongs to another owner.`, { currentSchemaVersion: existing.schemaVersion });
    }
  }

  const candidate: StoredCustomSchema = {
    id: existing?.id ?? 0,
    slug: def.slug,
    storageEngine: def.storageEngine,
    fields: def.fields,
    indexes: def.indexes ?? null,
    status: def.status,
    schemaVersion: existing?.schemaVersion ?? 0,
  };

  if (existing && sameDefinition(existing, def)) {
    const ready = !driver.requiresDdl || def.storageEngine !== 'table' || (await verifyTableStorage(payload, def, { payload, req: options.req, txClient: options.txClient }));
    if (ready) return { schema: existing, created: false, unchanged: true, storage: { engine: def.storageEngine, statements: [] } };
  }

  // Validate the plugin boundary and slug collisions before any DDL runs, so a 409 cannot leave an orphan table.
  assertPluginBoundary(def);
  if (!existing) {
    const live = payload.collections as unknown as Record<string, unknown> | undefined;
    if (live && Object.hasOwn(live, def.slug)) {
      throw new SchemaLifecycleError(409, `"${def.slug}" collides with an existing collection.`);
    }
  }

  const runStorage = (ctx: StorageContext) => (existing && existing.status !== 'archived' ? driver.evolve(ctx, existing, candidate) : driver.provision(ctx, candidate));

  // A caller that already holds a transaction (V1-M6 first-boot setup) owns atomicity on both dialects.
  // SQLite DDL is transactional, so no staging marker is needed: a rollback removes the table too.
  // The staging marker is written outside the caller's transaction and would block on its write lock.
  const callerOwnsTransaction = Boolean(options.txClient) || (options.req?.transactionID !== undefined && options.req?.transactionID !== null);

  // PostgreSQL, or a caller-owned transaction: DDL and metadata commit together.
  if (dialect === 'postgres' || !driver.requiresDdl || callerOwnsTransaction) {
    const ownTx = !options.txClient && (options.req?.transactionID === undefined || options.req?.transactionID === null);
    const txId = ownTx && dialect === 'postgres' ? await payload.db.beginTransaction() : null;
    const req = (txId !== null && txId !== undefined
      ? { ...(options.req ?? {}), payload, transactionID: txId, context: { ...(options.req?.context ?? {}) } }
      : options.req) as PayloadRequest | undefined;
    try {
      if (dialect === 'postgres') {
        await executeRawSql(payload, 'SELECT pg_advisory_xact_lock(hashtext(?))', [`sartham:schema:${def.slug}`], { req, txClient: options.txClient });
      }
      const statements = await runStorage({ payload, req, txClient: options.txClient });
      if (driver.requiresDdl && def.storageEngine === 'table' && !(await verifyTableStorage(payload, def, { payload, req, txClient: options.txClient }))) {
        throw new SchemaLifecycleError(500, `Storage for "${def.slug}" could not be verified.`);
      }
      const schema = await writeMetadata(payload, def, existing, req, options);
      if (txId !== null && txId !== undefined) await payload.db.commitTransaction(txId);
      return { schema, created: !existing, unchanged: false, storage: { engine: def.storageEngine, statements } };
    } catch (error) {
      if (txId !== null && txId !== undefined) await payload.db.rollbackTransaction(txId).catch(() => undefined);
      throw error;
    }
  }

  // SQLite with DDL: stage, run DDL under the lock, then publish only after verification.
  const marker: StagingMarker = { slug: def.slug, definition: def, existingId: existing?.id, token: randomUUID(), stagedAt: new Date().toISOString() };
  await setMarker(payload, marker);
  let statements: string[];
  try {
    statements = await runStorage({ payload, req: options.req });
    if (def.storageEngine === 'table' && !(await verifyTableStorage(payload, def, { payload, req: options.req }))) {
      throw new SchemaLifecycleError(500, `Storage for "${def.slug}" could not be verified.`);
    }
  } catch (error) {
    await clearMarker(payload, def.slug).catch(() => undefined);
    throw error;
  }
  let schema: StoredCustomSchema;
  try {
    schema = await writeMetadata(payload, def, existing, options.req, options);
  } catch (error) {
    // Metadata was rejected after DDL ran: remove a table this call created and clear the marker.
    if (!existing && def.storageEngine === 'table') {
      await executeRawSql(payload, `DROP TABLE IF EXISTS ${quoteSqlIdentifier(getDynamicTableName(def.slug))}`, [], { req: options.req }).catch(() => undefined);
    }
    await clearMarker(payload, def.slug).catch(() => undefined);
    throw error;
  }
  await clearMarker(payload, def.slug);
  return { schema, created: !existing, unchanged: false, storage: { engine: def.storageEngine, statements } };
}

async function runLocked<T>(slug: string, payload: Payload, options: LifecycleOptions, fn: () => Promise<T>): Promise<T> {
  const body = () =>
    withProcessMutex(`schema:${slug}`, () => (getActiveSqlDialect(payload) === 'sqlite' ? withSqliteLockFile(slug, fn) : fn()));
  try {
    return options.reuseActiveWriterScope ? await body() : await trackActiveWriter(body);
  } catch (error) {
    throw asLifecycleError(error);
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Single-object input documented in m4/OUTPUTS.md (Task 4.1.6). `schema` is the definition. */
export interface PublishSchemaObjectInput extends LifecycleOptions {
  payload: Payload;
  schema: unknown;
  expectedSchemaVersion?: number;
}
export type EvolveSchemaObjectInput = PublishSchemaObjectInput;

/** Result documented in m4/OUTPUTS.md (Task 4.1.6). `purged` is `null` because purges are scheduled after commit. */
export interface SchemaLifecycleOutput {
  operation: 'created' | 'updated' | 'archived';
  schema: StoredCustomSchema;
  storage: { executedStatements: number; storageEngine: string; tableName: string | null; statements: string[] };
  purged: null;
}

function toLifecycleOutput(result: SchemaLifecycleResult): SchemaLifecycleOutput {
  return {
    operation: result.created ? 'created' : 'updated',
    schema: result.schema,
    storage: {
      executedStatements: result.storage.statements.length,
      storageEngine: result.storage.engine,
      tableName: result.storage.engine === 'table' ? getDynamicTableName(result.schema.slug) : null,
      statements: result.storage.statements,
    },
    purged: null,
  };
}

function isObjectInput(value: unknown): value is PublishSchemaObjectInput {
  return typeof value === 'object' && value !== null && 'payload' in value && 'schema' in value && !('definition' in value);
}

async function publishWithPayload(payload: Payload, input: PublishSchemaInput): Promise<SchemaLifecycleResult> {
  const def = parseDefinition(input.definition);
  getStorageEngineDriver(def.storageEngine);
  const result = await runLocked(def.slug, payload, input, () => applyRevision(payload, def, input));
  if (!result.unchanged) afterCommit(payload, result.schema, input.purgeReason ?? 'schema_published', input);
  return result;
}

async function evolveWithPayload(payload: Payload, input: PublishSchemaInput): Promise<SchemaLifecycleResult> {
  const def = parseDefinition(input.definition);
  getStorageEngineDriver(def.storageEngine);
  const result = await runLocked(def.slug, payload, input, () => applyRevision(payload, def, { ...input, requireExisting: true }));
  if (!result.unchanged) afterCommit(payload, result.schema, input.purgeReason ?? 'schema_evolved', input);
  return result;
}

/**
 * Creates or updates a schema and forces `status: 'published'`.
 * Call as `publishSchema({ payload, schema, ... })` for the documented `SchemaLifecycleOutput`,
 * or as `publishSchema(payload, { definition, ... })` for the internal `SchemaLifecycleResult`.
 */
export function publishSchema(input: PublishSchemaObjectInput): Promise<SchemaLifecycleOutput>;
export function publishSchema(payload: Payload, input: PublishSchemaInput): Promise<SchemaLifecycleResult>;
export async function publishSchema(
  first: Payload | PublishSchemaObjectInput,
  second?: PublishSchemaInput,
): Promise<SchemaLifecycleResult | SchemaLifecycleOutput> {
  if (second === undefined && isObjectInput(first)) {
    const { payload, schema, ...rest } = first;
    return toLifecycleOutput(await publishWithPayload(payload, { ...rest, definition: schema }));
  }
  return publishWithPayload(first as Payload, second as PublishSchemaInput);
}

/**
 * Updates an existing schema. Only non-destructive storage changes are allowed.
 * Accepts the same two call forms as `publishSchema`.
 */
export function evolveSchema(input: EvolveSchemaObjectInput): Promise<SchemaLifecycleOutput>;
export function evolveSchema(payload: Payload, input: PublishSchemaInput): Promise<SchemaLifecycleResult>;
export async function evolveSchema(
  first: Payload | EvolveSchemaObjectInput,
  second?: PublishSchemaInput,
): Promise<SchemaLifecycleResult | SchemaLifecycleOutput> {
  if (second === undefined && isObjectInput(first)) {
    const { payload, schema, ...rest } = first;
    return toLifecycleOutput(await evolveWithPayload(payload, { ...rest, definition: schema }));
  }
  return evolveWithPayload(first as Payload, second as PublishSchemaInput);
}

/** Sets `archived` and renames `ext_<slug>` aside. Never drops a table. */
export async function archiveSchema(payload: Payload, input: ArchiveSchemaInput): Promise<SchemaLifecycleResult> {
  const result = await runLocked(input.slug, payload, input, async () => {
    const existing = await findSchemaBySlug(payload, input.slug, input.req);
    if (!existing) throw new SchemaLifecycleError(404, `Schema "${input.slug}" does not exist.`);
    if (input.expectedSchemaVersion !== undefined && input.expectedSchemaVersion !== existing.schemaVersion) {
      throw new SchemaLifecycleError(409, `Schema "${input.slug}" has changed (version ${existing.schemaVersion}).`, { currentSchemaVersion: existing.schemaVersion });
    }
    if (existing.status === 'archived') return { schema: existing, created: false, unchanged: true, storage: { engine: existing.storageEngine, statements: [] } };
    const driver = getStorageEngineDriver(existing.storageEngine);
    const statements = await driver.archive({ payload, req: input.req, txClient: input.txClient }, existing);
    const doc = await payload.update({
      collection: CUSTOM_SCHEMAS_SLUG as never,
      id: existing.id,
      data: { status: 'archived' } as never,
      overrideAccess: true,
      depth: 0,
      context: lifecycleContext(input),
      ...(input.req ? { req: input.req } : {}),
    });
    return { schema: toStored(doc as unknown as Record<string, unknown>), created: false, unchanged: false, storage: { engine: existing.storageEngine, statements } };
  });
  if (!result.unchanged) afterCommit(payload, result.schema, input.purgeReason ?? 'schema_archived', input);
  return result;
}

export interface ReconcileResult {
  completed: string[];
  rolledBack: string[];
}

/** Finishes or rolls back SQLite revisions interrupted between DDL and the metadata write. */
export async function reconcileStagedSchemas(payload: Payload): Promise<ReconcileResult> {
  const out: ReconcileResult = { completed: [], rolledBack: [] };
  const keys = (await payload.kv.keys()).filter((k) => k.startsWith(SCHEMA_STAGING_PREFIX));
  for (const key of keys) {
    const marker = (await payload.kv.get(key)) as StagingMarker | null;
    const slug = key.slice(SCHEMA_STAGING_PREFIX.length);
    if (!marker || marker.slug !== slug || !marker.definition) {
      await payload.kv.delete(key);
      out.rolledBack.push(slug);
      continue;
    }
    await runLocked(slug, payload, {}, async () => {
      const def = parseDefinition(marker.definition);
      const ready = def.storageEngine !== 'table' || (await verifyTableStorage(payload, def, { payload }));
      if (!ready) {
        await clearMarker(payload, slug);
        out.rolledBack.push(slug);
        return;
      }
      const existing = await findSchemaBySlug(payload, slug);
      if (!existing || !sameDefinition(existing, def)) await writeMetadata(payload, def, existing, undefined, {});
      await clearMarker(payload, slug);
      out.completed.push(slug);
    });
  }
  return out;
}

export const schemaLifecycleService = {
  publishSchema,
  evolveSchema,
  archiveSchema,
  reconcileStagedSchemas,
  findSchemaBySlug,
};
