import type { Payload } from 'payload';
import {
  CustomSchemaRbacRulesSchema,
  LocaleCodeSchema,
  SupportedLocalesSchema,
  type CustomFieldDefinition,
} from '@sartham/sdk/schemas/customEntryContracts';
import { CUSTOM_ENTRY_SLUG_REGEX } from '@/collections/CustomEntries';
import { CUSTOM_SCHEMAS_SLUG } from '@/collections/CustomSchemas';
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
  type EntryWrite,
  type EntrySort,
  type EntryTranslations,
  type StoredCustomSchema,
  resolveStoredSchemaLocales,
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
  return withLocaleConfig(payload, schema);
}

/** `StoredCustomSchema` rows carry the locale config when the lifecycle loader maps it. Otherwise read the two columns. */
async function withLocaleConfig(payload: Payload, schema: StoredCustomSchema): Promise<StoredCustomSchema> {
  if ('defaultLocale' in schema || 'supportedLocales' in schema) return schema;
  let doc: Record<string, unknown> | null = null;
  try {
    doc = (await payload.findByID({
      collection: CUSTOM_SCHEMAS_SLUG as never,
      id: schema.id,
      depth: 0,
      overrideAccess: true,
      select: { defaultLocale: true, supportedLocales: true } as never,
    })) as unknown as Record<string, unknown> | null;
  } catch {
    doc = null;
  }
  const defaultLocale = LocaleCodeSchema.safeParse(doc?.defaultLocale);
  const supported = SupportedLocalesSchema.safeParse(doc?.supportedLocales);
  return { ...schema, defaultLocale: defaultLocale.success ? defaultLocale.data : null, supportedLocales: supported.success ? supported.data : null };
}

// ---------------------------------------------------------------------------
// Locale resolution
// ---------------------------------------------------------------------------

const UNSUPPORTED_LOCALE = 'Unsupported locale.';
const MAX_ACCEPT_LANGUAGE_LENGTH = 512;
const MAX_ACCEPT_LANGUAGE_TAGS = 32;

export interface ExtLocaleMeta {
  /** The locale that produced the values. `?locale=all` reports the default locale. */
  locale: string;
  isMultiLocale: boolean;
}

export interface ExtRequestOptions {
  /** Raw `?locale=` value (`null` when absent). */
  queryLocale?: string | null;
  /** Raw `?fallback=` value (`null` when absent). */
  fallback?: string | null;
  /** `Accept-Language`, for read requests only. */
  acceptLanguage?: string | null;
  /** Called with the resolved locale before the operation runs, so the route can set response headers. */
  onResolved?: (meta: ExtLocaleMeta) => void;
}

const findSupported = (supported: readonly string[], code: string): string | undefined => supported.find((c) => c.toLowerCase() === code.toLowerCase());

function matchAcceptLanguage(supported: readonly string[], header: string): string | undefined {
  const tags = header
    .slice(0, MAX_ACCEPT_LANGUAGE_LENGTH)
    .split(',')
    .slice(0, MAX_ACCEPT_LANGUAGE_TAGS)
    .flatMap((part, index) => {
      const [rawTag = '', ...params] = part.trim().split(';');
      const tag = LocaleCodeSchema.safeParse(rawTag.trim());
      if (!tag.success) return [];
      let q = 1;
      for (const param of params) {
        const m = /^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/i.exec(param);
        if (!m) return [];
        q = Number(m[1]);
      }
      return q > 0 ? [{ code: tag.data, q, index }] : [];
    })
    .sort((a, b) => b.q - a.q || a.index - b.index);
  for (const { code } of tags) {
    const exact = findSupported(supported, code);
    if (exact) return exact;
    const language = code.split('-')[0]?.toLowerCase();
    const byLanguage = supported.find((c) => c.split('-')[0]?.toLowerCase() === language);
    if (byLanguage) return byLanguage;
  }
  return undefined;
}

/**
 * Order: explicit `?locale=`, then `Accept-Language`, then the schema default. A present but invalid or unsupported
 * `?locale=` is a 400. `Accept-Language` never fails: an unmatched or malformed header falls to the default.
 */
export function resolveExtRequestLocale(
  schema: Pick<StoredCustomSchema, 'defaultLocale' | 'supportedLocales'>,
  queryLocale: string | null | undefined,
  acceptLanguage?: string | null,
): string {
  const config = resolveStoredSchemaLocales(schema);
  if (queryLocale !== null && queryLocale !== undefined) {
    const parsed = LocaleCodeSchema.safeParse(queryLocale);
    const hit = parsed.success ? findSupported(config.supportedLocales, parsed.data) : undefined;
    if (!hit) throw new ExtQueryError(400, UNSUPPORTED_LOCALE);
    return hit;
  }
  return (typeof acceptLanguage === 'string' ? matchAcceptLanguage(config.supportedLocales, acceptLanguage) : undefined) ?? config.defaultLocale;
}

function parseFallback(raw: string | null | undefined): boolean {
  if (raw === null || raw === undefined || raw === 'true') return true;
  if (raw === 'false') return false;
  throw new ExtQueryError(400, 'fallback must be true or false.');
}

/** Writes use the explicit `?locale=` or the default. `Accept-Language`, `locale=all` and `fallback` are not for writes. */
function resolveWriteLocale(schema: StoredCustomSchema, options: ExtRequestOptions): string {
  if (options.queryLocale === 'all') throw new ExtQueryError(400, 'locale=all is only available on reads.');
  if (options.fallback !== null && options.fallback !== undefined) throw new ExtQueryError(400, 'fallback is only available on reads.');
  return resolveExtRequestLocale(schema, options.queryLocale ?? null, null);
}

interface LocaleView {
  schema: StoredCustomSchema;
  locale: string;
  fallback: boolean;
  all: boolean;
}

function effectiveData(view: LocaleView, entry: CustomEntry): Record<string, unknown> {
  if (view.all || view.locale === resolveStoredSchemaLocales(view.schema).defaultLocale) return entry.data;
  const translated = entry.translations?.[view.locale];
  let data = entry.data;
  for (const field of view.schema.fields) {
    if (field.localized !== true) continue;
    if (data === entry.data) data = { ...entry.data };
    if (translated && Object.hasOwn(translated, field.name)) data[field.name] = translated[field.name];
    else if (!view.fallback) delete data[field.name];
  }
  return data;
}

/** Only localized fields that exist in the schema and survive `select`. */
function visibleTranslations(view: LocaleView, entry: CustomEntry, select?: string[]): EntryTranslations {
  const out: EntryTranslations = {};
  const localized = new Set(view.schema.fields.filter((f) => f.localized === true).map((f) => f.name));
  for (const [locale, values] of Object.entries(entry.translations ?? {})) {
    if (FORBIDDEN_KEYS.has(locale)) continue;
    const kept: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(values)) {
      if (localized.has(name) && !FORBIDDEN_KEYS.has(name) && (!select || select.includes(name))) kept[name] = value;
    }
    if (Object.keys(kept).length > 0) out[locale] = kept;
  }
  return out;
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
  /** Raw `?locale=` (`all` or a code). Validated against the schema by `listEntries`. */
  requestedLocale?: string;
  fallback?: boolean;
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
  let requestedLocale: string | undefined;
  let fallback: boolean | undefined;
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
    } else if (key === 'locale') {
      requestedLocale = value;
    } else if (key === 'fallback') {
      fallback = parseFallback(value);
    } else if (key === 'by' || key === 'soft' || key === 'depth') {
      continue;
    } else {
      throw new ExtQueryError(400, `Unknown query parameter "${key}".`);
    }
  }
  return { where, sort, limit, page, select, ...(requestedLocale !== undefined ? { requestedLocale } : {}), ...(fallback !== undefined ? { fallback } : {}) };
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

function validateLocalizedData(schema: StoredCustomSchema, data: Record<string, unknown>): Record<string, unknown> {
  let compiled;
  try {
    compiled = schemaCompiler.compile({ id: schema.id, slug: schema.slug, schemaVersion: schema.schemaVersion, updatedAt: schema.updatedAt, fields: schema.fields });
  } catch (error) {
    throw new ExtQueryError(409, `Schema "${schema.slug}" cannot be compiled: ${(error as Error).message}`);
  }
  const res = compiled.validateLocalizedPartial(data);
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
  /** Present only for `?locale=all`. */
  translations?: EntryTranslations;
}

function toDto(entry: CustomEntry, select?: string[], view?: LocaleView): ExtEntryDto {
  const source = view ? effectiveData(view, entry) : entry.data;
  let data = source;
  if (select) {
    data = {};
    for (const k of select) if (k in source) data[k] = source[k];
  }
  const dto: ExtEntryDto = { id: entry.id, slug: entry.slug, status: entry.status, data, createdAt: entry.createdAt, updatedAt: entry.updatedAt };
  if (view?.all) dto.translations = visibleTranslations(view, entry, select);
  return dto;
}

export interface ExtWriteResult {
  doc: ExtEntryDto;
  purgeError?: string;
}

async function purgeAfterWrite(
  schema: StoredCustomSchema,
  before: CustomEntry | null,
  after: CustomEntry | null,
  actor: ExtActor,
  locales: readonly string[] = [],
): Promise<string | undefined> {
  const paths = new Set<string>([`/${schema.slug}`]);
  if (before) paths.add(`/${schema.slug}/${before.slug}`);
  if (after) paths.add(`/${schema.slug}/${after.slug}`);
  if (resolveStoredSchemaLocales(schema).isMultiLocale) {
    for (const locale of locales) {
      if (before) paths.add(`/${locale}/${schema.slug}/${before.slug}`);
      if (after) paths.add(`/${locale}/${schema.slug}/${after.slug}`);
    }
  }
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

export async function listEntries(payload: Payload, slug: string, params: URLSearchParams, actor: ExtActor, options: ExtRequestOptions = {}) {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'read', actor);
  const { requestedLocale, fallback, ...query } = parseExtListQueryParams(params, schema);
  const config = resolveStoredSchemaLocales(schema);
  const all = requestedLocale === 'all';
  const locale = all ? config.defaultLocale : resolveExtRequestLocale(schema, requestedLocale ?? null, options.acceptLanguage);
  const view: LocaleView = { schema, locale, fallback: fallback ?? true, all };
  options.onResolved?.({ locale, isMultiLocale: config.isMultiLocale });
  if (!isPrivileged(actor)) {
    if (schema.status !== 'published') throw new ExtQueryError(404, 'Not found.');
    query.where.push({ field: 'status', op: 'equals', value: 'published' });
  }
  const res = await driverFor(schema).listEntries({ payload }, schema, { ...query, locale: { code: locale, fallback: view.fallback } });
  return { ...res, docs: res.docs.map((d) => toDto(d, query.select, view)) };
}

async function findTarget(payload: Payload, schema: StoredCustomSchema, target: TargetSelector): Promise<CustomEntry | null> {
  const driver = driverFor(schema);
  const hit = await driver.getEntry({ payload }, schema, { by: target.by, value: target.value });
  if (hit || !target.fallbackToSlug) return hit;
  return driver.getEntry({ payload }, schema, { by: 'slug', value: target.value });
}

export async function getEntry(
  payload: Payload,
  slug: string,
  target: TargetSelector,
  actor: ExtActor,
  select?: string[],
  options: ExtRequestOptions = {},
): Promise<ExtEntryDto> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'read', actor);
  const allowed = select ? allowedFieldNames(schema) : null;
  const checked = select && allowed ? select.map((s) => checkField(s, allowed)) : undefined;
  const config = resolveStoredSchemaLocales(schema);
  const all = options.queryLocale === 'all';
  const locale = all ? config.defaultLocale : resolveExtRequestLocale(schema, options.queryLocale ?? null, options.acceptLanguage);
  const view: LocaleView = { schema, locale, fallback: parseFallback(options.fallback), all };
  options.onResolved?.({ locale, isMultiLocale: config.isMultiLocale });
  const entry = await findTarget(payload, schema, target);
  if (!entry) throw new ExtQueryError(404, 'Not found.');
  if (!isPrivileged(actor) && (schema.status !== 'published' || entry.status !== 'published')) throw new ExtQueryError(404, 'Not found.');
  return toDto(entry, checked, view);
}

export async function createEntry(payload: Payload, slug: string, body: unknown, actor: ExtActor, options: ExtRequestOptions = {}): Promise<ExtWriteResult> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'create', actor);
  if (!isPrivileged(actor) && schema.status !== 'published') throw new ExtQueryError(404, 'Not found.');
  const config = resolveStoredSchemaLocales(schema);
  const locale = resolveWriteLocale(schema, options);
  if (locale !== config.defaultLocale) throw new ExtQueryError(400, 'Create entries in the default locale first.');
  options.onResolved?.({ locale, isMultiLocale: config.isMultiLocale });
  const input = normalizeEntryBody(body, schema);
  if (!input.slug) throw new ExtQueryError(400, 'slug is required.');
  const status = input.status ?? 'draft';
  assertTransition(undefined, status);
  if (!isPrivileged(actor) && status !== 'draft') throw new ExtQueryError(400, 'Only drafts can be created without editor access.');
  const data = validateData(schema, input.data);
  const driver = driverFor(schema);
  return trackActiveWriter(async () => {
    const created = await driver.createEntry({ payload }, schema, { slug: input.slug as string, status, data }).catch(mapStorageError);
    const purgeError = await purgeAfterWrite(schema, null, created, actor, [locale]);
    return { doc: toDto(created, undefined, { schema, locale, fallback: true, all: false }), purgeError };
  });
}

/**
 * Splits a write for a non-default locale: localized fields go to `translations[locale]` (a `null` removes the key),
 * everything else is validated and merged into the base store. `put` replaces only that locale's translations.
 */
function localizedUpdate(
  schema: StoredCustomSchema,
  existing: CustomEntry,
  locale: string,
  input: Record<string, unknown>,
  mode: 'patch' | 'put',
): { data: Record<string, unknown>; translations: EntryTranslations | null } {
  const shared: Record<string, unknown> = {};
  const perLocale: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (schema.fields.find((f) => f.name === key)?.localized === true) perLocale[key] = value;
    else shared[key] = value;
  }
  const data = validateData(schema, { ...existing.data, ...shared });
  const validated = validateLocalizedData(schema, perLocale);
  const merged = { ...(mode === 'put' ? {} : (existing.translations?.[locale] ?? {})), ...validated };
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) if (value !== null && value !== undefined) next[key] = value;
  const translations: EntryTranslations = { ...(existing.translations ?? {}) };
  if (Object.keys(next).length > 0) translations[locale] = next;
  else delete translations[locale];
  return { data, translations: Object.keys(translations).length > 0 ? translations : null };
}

export async function updateEntry(
  payload: Payload,
  slug: string,
  target: TargetSelector,
  body: unknown,
  actor: ExtActor,
  mode: 'patch' | 'put' = 'patch',
  options: ExtRequestOptions = {},
): Promise<ExtWriteResult> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, 'update', actor);
  const config = resolveStoredSchemaLocales(schema);
  const locale = resolveWriteLocale(schema, options);
  options.onResolved?.({ locale, isMultiLocale: config.isMultiLocale });
  const input = normalizeEntryBody(body, schema);
  const driver = driverFor(schema);
  return trackActiveWriter(async () => {
    const existing = await findTarget(payload, schema, target);
    if (!existing) throw new ExtQueryError(404, 'Not found.');
    const status = input.status ?? existing.status;
    assertTransition(existing.status, status);
    let write: EntryWrite;
    if (locale === config.defaultLocale) {
      const merged = mode === 'put' ? input.data : { ...existing.data, ...input.data };
      write = { slug: input.slug ?? existing.slug, status, data: validateData(schema, merged) };
    } else {
      write = { slug: input.slug ?? existing.slug, status, ...localizedUpdate(schema, existing, locale, input.data, mode) };
    }
    const updated = await driver.updateEntry({ payload }, schema, existing.id, write).catch(mapStorageError);
    // A slug or status change moves the entry in every locale. A content change touches only the written locale.
    const everyLocale = updated.slug !== existing.slug || updated.status !== existing.status;
    const purgeError = await purgeAfterWrite(schema, existing, updated, actor, everyLocale ? config.supportedLocales : [locale]);
    return { doc: toDto(updated, undefined, { schema, locale, fallback: true, all: false }), purgeError };
  });
}

export async function deleteEntry(
  payload: Payload,
  slug: string,
  target: TargetSelector,
  actor: ExtActor,
  soft = false,
  options: ExtRequestOptions = {},
): Promise<ExtWriteResult & { deleted: boolean }> {
  const schema = await loadCustomSchemaBySlug(payload, slug);
  assertAllowed(schema, soft ? 'update' : 'delete', actor);
  const config = resolveStoredSchemaLocales(schema);
  const locale = resolveWriteLocale(schema, options);
  options.onResolved?.({ locale, isMultiLocale: config.isMultiLocale });
  const driver = driverFor(schema);
  const view: LocaleView = { schema, locale, fallback: true, all: false };
  return trackActiveWriter(async () => {
    const existing = await findTarget(payload, schema, target);
    if (!existing) throw new ExtQueryError(404, 'Not found.');
    if (soft) {
      const archived = await driver.updateEntry({ payload }, schema, existing.id, { slug: existing.slug, status: 'archived', data: existing.data }).catch(mapStorageError);
      const purgeError = await purgeAfterWrite(schema, existing, archived, actor, config.supportedLocales);
      return { doc: toDto(archived, undefined, view), deleted: false, purgeError };
    }
    const removed = await driver.deleteEntry({ payload }, schema, existing.id);
    if (!removed) throw new ExtQueryError(404, 'Not found.');
    const purgeError = await purgeAfterWrite(schema, existing, null, actor, config.supportedLocales);
    return { doc: toDto(removed, undefined, view), deleted: true, purgeError };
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
  resolveExtRequestLocale,
};
