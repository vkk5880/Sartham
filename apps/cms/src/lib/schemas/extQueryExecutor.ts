import type { Payload } from 'payload';
import { CustomSchemaRbacRulesSchema, type CustomFieldDefinition } from '@sartham/sdk/schemas/customEntryContracts';
import { CUSTOM_ENTRY_SLUG_REGEX } from '@/collections/CustomEntries';
import { extractUserRoles } from '@/lib/auth/access';
import { dispatchGatewayPurge } from '@/lib/cache/purge';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { findSchemaBySlug } from '@/lib/schemas/schemaLifecycle';
import {
  StorageConflictError,
  UnregisteredStorageEngineError,
  getStorageEngineDriver,
  type CustomEntry,
  type EntryListQuery,
  type EntryOperator,
  type EntryPredicate,
  type EntrySort,
  type StoredCustomSchema,
} from '@/lib/schemas/storageRegistry';
import { schemaCompiler } from '@/lib/schemas/validator';

/**
 * Door 2 executor. Runs the shared checks (schema state, RBAC, allowlists, validation) and then
 * delegates to the schema's storage engine. Route handlers stay thin.
 */

export const EXT_SYSTEM_FIELDS = ['id', 'slug', 'status', 'createdAt', 'updatedAt'] as const;
export const EXT_OPERATORS: readonly EntryOperator[] = ['equals', 'greater_than', 'less_than', 'contains'];
export const MAX_EXT_PREDICATES = 20;
export const MAX_EXT_LIMIT = 100;
export const DEFAULT_EXT_LIMIT = 10;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CLIENT_FORBIDDEN = ['id', 'createdAt', 'updatedAt', 'aiBatchId', 'schemaSlug', 'ai_batch_id', 'created_at', 'updated_at', 'schema_slug'];
const ENVELOPE_KEYS = new Set(['slug', 'status', 'data']);
const STATUSES = new Set(['draft', 'published', 'archived']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class ExtQueryError extends Error {
  readonly status: number;
  readonly details?: unknown;
  constructor(status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'ExtQueryError';
    this.status = status;
    this.details = details;
  }
}

export type ExtOperation = 'read' | 'create' | 'update' | 'delete';
export type ExtPolicy = 'public' | 'authenticated' | 'editor' | 'superadmin';

export interface ExtActor {
  user: unknown | null;
  roles: string[];
}

export const anonymousActor = (): ExtActor => ({ user: null, roles: [] });
export const actorFromUser = (user: unknown): ExtActor => ({ user: user ?? null, roles: user ? extractUserRoles(user) : [] });

const isPrivileged = (actor: ExtActor) => actor.roles.includes('superadmin') || actor.roles.includes('editor');

/** Missing or malformed rules fail closed with 403. */
export function parseRbacRules(rules: unknown): Record<ExtOperation, ExtPolicy> {
  const parsed = CustomSchemaRbacRulesSchema.safeParse(rules);
  if (!parsed.success) throw new ExtQueryError(403, 'This schema has no valid access rules.');
  return parsed.data as Record<ExtOperation, ExtPolicy>;
}

export function policyAllows(policy: ExtPolicy, actor: ExtActor): boolean {
  switch (policy) {
    case 'public':
      return true;
    case 'authenticated':
      return actor.user !== null;
    case 'editor':
      return actor.roles.includes('editor') || actor.roles.includes('superadmin');
    case 'superadmin':
      return actor.roles.includes('superadmin');
    default:
      return false;
  }
}

function assertAllowed(schema: StoredCustomSchema, op: ExtOperation, actor: ExtActor): void {
  const rules = parseRbacRules(schema.rbacRules);
  if (!policyAllows(rules[op], actor)) throw new ExtQueryError(actor.user ? 403 : 401, 'You are not allowed to do this.');
}

/** Loads a live schema. Missing and archived schemas are a 404. */
export async function loadCustomSchemaBySlug(payload: Payload, slug: string): Promise<StoredCustomSchema> {
  if (typeof slug !== 'string' || !/^[a-z][a-z0-9_-]{1,62}$/.test(slug)) throw new ExtQueryError(404, 'Not found.');
  const schema = await findSchemaBySlug(payload, slug);
  if (!schema || schema.status === 'archived') throw new ExtQueryError(404, 'Not found.');
  return schema;
}

function driverFor(schema: StoredCustomSchema) {
  try {
    return getStorageEngineDriver(schema.storageEngine);
  } catch (error) {
    if (error instanceof UnregisteredStorageEngineError) throw new ExtQueryError(409, `Storage engine "${schema.storageEngine}" is not available.`);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Query parsing
// ---------------------------------------------------------------------------

export interface ExtListParams extends EntryListQuery {
  select?: string[];
}

function allowedFieldNames(schema: Pick<StoredCustomSchema, 'fields'>): Set<string> {
  return new Set<string>([...EXT_SYSTEM_FIELDS, ...schema.fields.map((f) => f.name)]);
}

function checkField(raw: string, allowed: Set<string>): string {
  const name = raw.startsWith('data.') ? raw.slice(5) : raw;
  if (FORBIDDEN_KEYS.has(name) || name === 'aiBatchId' || !allowed.has(name)) throw new ExtQueryError(400, `Field "${raw}" cannot be queried.`);
  return name;
}

function coerceValue(field: CustomFieldDefinition | undefined, name: string, raw: string): string | number | boolean | null {
  if (raw === 'null') return null;
  if (field?.type === 'number') {
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(n)) throw new ExtQueryError(400, `"${name}" expects a number.`);
    return n;
  }
  if (field?.type === 'boolean') {
    if (raw !== 'true' && raw !== 'false') throw new ExtQueryError(400, `"${name}" expects true or false.`);
    return raw === 'true';
  }
  if (name === 'status' && !STATUSES.has(raw)) throw new ExtQueryError(400, 'Invalid status filter.');
  return raw;
}

/** Strict allowlist for `where`, `sort`, `select`, `limit` and `page`. Everything else is a 400. */
export function parseExtListQueryParams(params: URLSearchParams, schema: Pick<StoredCustomSchema, 'fields'>): ExtListParams {
  const allowed = allowedFieldNames(schema);
  const where: EntryPredicate[] = [];
  let sort: EntrySort[] = [];
  let select: string[] | undefined;
  let limit = DEFAULT_EXT_LIMIT;
  let page = 1;
  for (const [key, value] of params.entries()) {
    if (key.startsWith('where[')) {
      const m = /^where\[([^\]]+)\]\[([^\]]+)\]$/.exec(key);
      if (!m) throw new ExtQueryError(400, 'Malformed where clause.');
      const name = checkField(m[1] as string, allowed);
      const op = m[2] as EntryOperator;
      if (!EXT_OPERATORS.includes(op)) throw new ExtQueryError(400, `Operator "${m[2]}" is not allowed.`);
      if (value.length > 1000) throw new ExtQueryError(400, 'Filter value is too long.');
      const field = schema.fields.find((f) => f.name === name);
      where.push({ field: name, op, value: op === 'contains' ? value : coerceValue(field, name, value) });
      if (where.length > MAX_EXT_PREDICATES) throw new ExtQueryError(400, `At most ${MAX_EXT_PREDICATES} filters are allowed.`);
    } else if (key === 'sort') {
      sort = value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => (s.startsWith('-') ? { field: checkField(s.slice(1), allowed), direction: 'desc' as const } : { field: checkField(s, allowed), direction: 'asc' as const }));
      if (sort.length > 5) throw new ExtQueryError(400, 'At most 5 sort fields are allowed.');
    } else if (key === 'select') {
      select = value.split(',').map((s) => checkField(s.trim(), allowed));
    } else if (key === 'limit') {
      if (!/^\d{1,4}$/.test(value)) throw new ExtQueryError(400, 'Invalid limit.');
      limit = Number(value);
      if (limit < 1 || limit > MAX_EXT_LIMIT) throw new ExtQueryError(400, `limit must be between 1 and ${MAX_EXT_LIMIT}.`);
    } else if (key === 'page') {
      if (!/^\d{1,6}$/.test(value) || Number(value) < 1) throw new ExtQueryError(400, 'Invalid page.');
      page = Number(value);
    } else if (key === 'by' || key === 'soft' || key === 'depth') {
      continue;
    } else {
      throw new ExtQueryError(400, `Unknown query parameter "${key}".`);
    }
  }
  return { where, sort, limit, page, select };
}

export type TargetSelector = { by: 'id' | 'slug'; value: string; fallbackToSlug: boolean };

/** `?by=id|slug`, otherwise integers and canonical UUIDs are ids first, slug-shaped strings are slugs. */
export function resolveTargetSelector(value: string, by: string | null | undefined): TargetSelector {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.includes('..') || /[/\\\0]/.test(value)) {
    throw new ExtQueryError(400, 'Invalid entry identifier.');
  }
  if (by !== null && by !== undefined) {
    if (by !== 'id' && by !== 'slug') throw new ExtQueryError(400, 'by must be "id" or "slug".');
    return { by, value, fallbackToSlug: false };
  }
  if (/^[1-9]\d{0,14}$/.test(value) || UUID_RE.test(value)) return { by: 'id', value, fallbackToSlug: CUSTOM_ENTRY_SLUG_REGEX.test(value) };
  if (CUSTOM_ENTRY_SLUG_REGEX.test(value)) return { by: 'slug', value, fallbackToSlug: false };
  throw new ExtQueryError(400, 'Invalid entry identifier.');
}

// ---------------------------------------------------------------------------
// Bodies
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export interface NormalizedBody {
  slug?: string;
  status?: string;
  data: Record<string, unknown>;
}

/** Accepts `{ slug, status, data: {...} }` or a flat `{ slug, status, ...fields }`. */
export function normalizeEntryBody(body: unknown, schema: Pick<StoredCustomSchema, 'fields'>): NormalizedBody {
  if (!isPlainObject(body)) throw new ExtQueryError(400, 'Body must be a JSON object.');
  const keys = Object.keys(body);
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) throw new ExtQueryError(400, 'Body contains a reserved key.');
    if (CLIENT_FORBIDDEN.includes(key)) throw new ExtQueryError(400, `"${key}" is set by the server.`);
  }
  const hasDataField = schema.fields.some((f) => f.name === 'data');
  const envelope = !hasDataField && isPlainObject(body.data) && keys.every((k) => ENVELOPE_KEYS.has(k));
  let data: Record<string, unknown>;
  if (envelope) {
    data = body.data as Record<string, unknown>;
    for (const key of Object.keys(data)) {
      if (CLIENT_FORBIDDEN.includes(key)) throw new ExtQueryError(400, `"${key}" is set by the server.`);
    }
  } else {
    data = {};
    for (const key of keys) if (key !== 'slug' && key !== 'status') data[key] = body[key];
  }
  const slug = body.slug;
  const status = body.status;
  if (slug !== undefined && (typeof slug !== 'string' || !CUSTOM_ENTRY_SLUG_REGEX.test(slug))) throw new ExtQueryError(400, 'Invalid slug.');
  if (status !== undefined && (typeof status !== 'string' || !STATUSES.has(status))) throw new ExtQueryError(400, 'Invalid status.');
  return { slug: slug as string | undefined, status: status as string | undefined, data };
}

function validateData(schema: StoredCustomSchema, data: Record<string, unknown>): Record<string, unknown> {
  let compiled;
  try {
    compiled = schemaCompiler.compile({ id: schema.id, slug: schema.slug, schemaVersion: schema.schemaVersion, updatedAt: schema.updatedAt, fields: schema.fields });
  } catch (error) {
    throw new ExtQueryError(409, `Schema "${schema.slug}" cannot be compiled: ${(error as Error).message}`);
  }
  const res = compiled.validate(data);
  if (!res.success) throw new ExtQueryError(400, 'Validation failed.', res.errors);
  return res.data;
}

function assertTransition(from: string | undefined, to: string): void {
  if (!STATUSES.has(to)) throw new ExtQueryError(400, 'Invalid status.');
  if (from === 'archived' && to === 'published') throw new ExtQueryError(400, 'Archived entries must return to draft before publishing.');
}

// ---------------------------------------------------------------------------
// Results and purge
// ---------------------------------------------------------------------------

export interface ExtEntryDto {
  id: string | number;
  slug: string;
  status: string;
  data: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

function toDto(entry: CustomEntry, select?: string[]): ExtEntryDto {
  let data = entry.data;
  if (select) {
    data = {};
    for (const k of select) if (k in entry.data) data[k] = entry.data[k];
  }
  return { id: entry.id, slug: entry.slug, status: entry.status, data, createdAt: entry.createdAt, updatedAt: entry.updatedAt };
}

export interface ExtWriteResult {
  doc: ExtEntryDto;
  purgeError?: string;
}

async function purgeAfterWrite(schema: StoredCustomSchema, before: CustomEntry | null, after: CustomEntry | null, actor: ExtActor): Promise<string | undefined> {
  const paths = new Set<string>([`/${schema.slug}`]);
  if (before) paths.add(`/${schema.slug}/${before.slug}`);
  if (after) paths.add(`/${schema.slug}/${after.slug}`);
  const leftPublished = before?.status === 'published' && after?.status !== 'published';
  const renamed = Boolean(before && after && before.slug !== after.slug);
  const actorId = (actor.user as { id?: string | number } | null)?.id;
  const errors: string[] = [];
  const send = async (mode: 'url' | 'version_bump') => {
    try {
      const res = await dispatchGatewayPurge({ mode, paths: mode === 'url' ? [...paths] : [], reason: 'custom_entry_write', actorId: actorId === undefined ? undefined : String(actorId) });
      if (!res.delivered && !res.skipped) errors.push(res.reason ?? `HTTP ${res.status ?? 'error'}`);
    } catch (error) {
      errors.push((error as Error).message);
    }
  };
  await send('url');
  if (leftPublished || renamed || !after || after.status === 'archived') await send('version_bump');
  if (errors.length > 0) {
    console.error(JSON.stringify({ level: 'error', event: 'ext_purge_failed', schema: schema.slug, errors }));
    return errors.join('; ').slice(0, 200);
  }
  return undefined;
}

function mapStorageError(error: unknown): never {
  if (error instanceof StorageConflictError) throw new ExtQueryError(409, error.message, error.field ? { field: error.field } : undefined);
  throw error;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export async function listEntries(payload: Payload, slug: string, params: URLSearchParams, actor: ExtActor) {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'read', actor);
  const query = parseExtListQueryParams(params, schema);
  if (!isPrivileged(actor)) {
    if (schema.status !== 'published') throw new ExtQueryError(404, 'Not found.');
    query.where.push({ field: 'status', op: 'equals', value: 'published' });
  }
  const res = await driverFor(schema).listEntries({ payload }, schema, query);
  return { ...res, docs: res.docs.map((d) => toDto(d, query.select)) };
}

async function findTarget(payload: Payload, schema: StoredCustomSchema, target: TargetSelector): Promise<CustomEntry | null> {
  const driver = driverFor(schema);
  const hit = await driver.getEntry({ payload }, schema, { by: target.by, value: target.value });
  if (hit || !target.fallbackToSlug) return hit;
  return driver.getEntry({ payload }, schema, { by: 'slug', value: target.value });
}

export async function getEntry(payload: Payload, slug: string, target: TargetSelector, actor: ExtActor, select?: string[]): Promise<ExtEntryDto> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'read', actor);
  const allowed = select ? allowedFieldNames(schema) : null;
  const checked = select && allowed ? select.map((s) => checkField(s, allowed)) : undefined;
  const entry = await findTarget(payload, schema, target);
  if (!entry) throw new ExtQueryError(404, 'Not found.');
  if (!isPrivileged(actor) && (schema.status !== 'published' || entry.status !== 'published')) throw new ExtQueryError(404, 'Not found.');
  return toDto(entry, checked);
}

export async function createEntry(payload: Payload, slug: string, body: unknown, actor: ExtActor): Promise<ExtWriteResult> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'create', actor);
  if (!isPrivileged(actor) && schema.status !== 'published') throw new ExtQueryError(404, 'Not found.');
  const input = normalizeEntryBody(body, schema);
  if (!input.slug) throw new ExtQueryError(400, 'slug is required.');
  const status = input.status ?? 'draft';
  assertTransition(undefined, status);
  if (!isPrivileged(actor) && status !== 'draft') throw new ExtQueryError(400, 'Only drafts can be created without editor access.');
  const data = validateData(schema, input.data);
  const driver = driverFor(schema);
  return trackActiveWriter(async () => {
    const created = await driver.createEntry({ payload }, schema, { slug: input.slug as string, status, data }).catch(mapStorageError);
    const purgeError = await purgeAfterWrite(schema, null, created, actor);
    return { doc: toDto(created), purgeError };
  });
}

export async function updateEntry(
  payload: Payload,
  slug: string,
  target: TargetSelector,
  body: unknown,
  actor: ExtActor,
  mode: 'patch' | 'put' = 'patch',
): Promise<ExtWriteResult> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'update', actor);
  const input = normalizeEntryBody(body, schema);
  const driver = driverFor(schema);
  return trackActiveWriter(async () => {
    const existing = await findTarget(payload, schema, target);
    if (!existing) throw new ExtQueryError(404, 'Not found.');
    const status = input.status ?? existing.status;
    assertTransition(existing.status, status);
    const merged = mode === 'put' ? input.data : { ...existing.data, ...input.data };
    const data = validateData(schema, merged);
    const updated = await driver
      .updateEntry({ payload }, schema, existing.id, { slug: input.slug ?? existing.slug, status, data })
      .catch(mapStorageError);
    const purgeError = await purgeAfterWrite(schema, existing, updated, actor);
    return { doc: toDto(updated), purgeError };
  });
}

export async function deleteEntry(payload: Payload, slug: string, target: TargetSelector, actor: ExtActor, soft = false): Promise<ExtWriteResult & { deleted: boolean }> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, soft ? 'update' : 'delete', actor);
  const driver = driverFor(schema);
  return trackActiveWriter(async () => {
    const existing = await findTarget(payload, schema, target);
    if (!existing) throw new ExtQueryError(404, 'Not found.');
    if (soft) {
      const archived = await driver.updateEntry({ payload }, schema, existing.id, { slug: existing.slug, status: 'archived', data: existing.data }).catch(mapStorageError);
      const purgeError = await purgeAfterWrite(schema, existing, archived, actor);
      return { doc: toDto(archived), deleted: false, purgeError };
    }
    const removed = await driver.deleteEntry({ payload }, schema, existing.id);
    if (!removed) throw new ExtQueryError(404, 'Not found.');
    const purgeError = await purgeAfterWrite(schema, existing, null, actor);
    return { doc: toDto(removed), deleted: true, purgeError };
  });
}

export const extQueryExecutor = {
  listEntries,
  getEntry,
  createEntry,
  updateEntry,
  deleteEntry,
  loadCustomSchemaBySlug,
  parseExtListQueryParams,
  resolveTargetSelector,
};
