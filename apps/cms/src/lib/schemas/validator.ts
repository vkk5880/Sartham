import { z } from 'zod';
import {
  BUILTIN_CUSTOM_FIELD_TYPES,
  RESERVED_SYSTEM_AND_PROTOTYPE_KEYS,
  type CustomFieldDefinition,
} from '@sartham/sdk/schemas/customEntryContracts';

/**
 * Runtime Zod compiler for Door 1/2 custom schemas. No `eval`, no `new Function`, no database access.
 * Compiled validators are cached by `${id}:${schemaVersion}:${updatedAt}` with an LRU bound.
 */

export const MAX_SAFE_REGEX_LENGTH = 512;
export const DEFAULT_MAX_ENTRY_BYTES = 1024 * 1024;
export const DEFAULT_MAX_ENTRY_DEPTH = 8;
export const DEFAULT_SCHEMA_CACHE_ENTRIES = 256;

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class SchemaCompilationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'SchemaCompilationError';
  }
}

// ---------------------------------------------------------------------------
// ReDoS guard
// ---------------------------------------------------------------------------

interface GroupFrame {
  hasAlternation: boolean;
  hasQuantified: boolean;
  startsQuantified: boolean;
  atoms: number;
  lookaround: boolean;
}

const isQuantifierAt = (p: string, i: number): { len: number; unbounded: boolean } | null => {
  const c = p[i];
  if (c === '*' || c === '+') return { len: p[i + 1] === '?' ? 2 : 1, unbounded: true };
  if (c === '?') return { len: p[i + 1] === '?' ? 2 : 1, unbounded: false };
  if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}\??/.exec(p.slice(i));
    if (!m) return null;
    const repeats = m[2] !== undefined && (m[3] === '' || Number(m[3]) > 1);
    return { len: m[0].length, unbounded: repeats };
  }
  return null;
};

/**
 * Rejects patterns longer than 512 characters, malformed syntax, quantified groups containing
 * alternation, and quantified groups that start with a quantified atom (`(a+)+`, `([a-z]+)*`).
 */
export function isSafeRegexPattern(pattern: unknown): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_SAFE_REGEX_LENGTH) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  if (/\\[1-9]/.test(pattern)) return false; // backreferences

  const stack: GroupFrame[] = [{ hasAlternation: false, hasQuantified: false, startsQuantified: false, atoms: 0, lookaround: false }];
  // The last completed atom: whether it is "dangerous" when quantified again.
  let last: { isGroup: boolean; frame?: GroupFrame } | null = null;
  let i = 0;
  const top = () => stack[stack.length - 1] as GroupFrame;

  // Source of the previous simple atom when it was unbounded-quantified right before the current atom.
  let prevQuant: string | null = null;
  let pendingPrev: string | null = null;
  let lastSrc: string | null = null;
  const isWide = (src: string) => src === '.' || src.startsWith('[^') || src === '\\S' || src === '\\W';

  const markAtom = (atom: { isGroup: boolean; frame?: GroupFrame }, src: string | null = null) => {
    top().atoms += 1;
    last = atom;
    pendingPrev = prevQuant;
    prevQuant = null;
    lastSrc = src;
  };

  while (i < pattern.length) {
    const c = pattern[i] as string;
    if (c === '\\') {
      markAtom({ isGroup: false }, pattern.slice(i, i + 2));
      i += 2;
    } else if (c === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j++;
      if (pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      markAtom({ isGroup: false }, pattern.slice(i, j + 1));
      i = j + 1;
    } else if (c === '(') {
      stack.push({ hasAlternation: false, hasQuantified: false, startsQuantified: false, atoms: 0, lookaround: false });
      last = null;
      prevQuant = null;
      const m = /^\(\?(?:[:=!]|<[=!]|<[A-Za-z][A-Za-z0-9]*>)/.exec(pattern.slice(i));
      if (m && /^\(\?(?:[=!]|<[=!])/.test(m[0])) top().lookaround = true;
      i += m ? m[0].length : 1;
    } else if (c === ')') {
      const frame = stack.pop();
      if (!frame || stack.length === 0) return false;
      const parent = top();
      if (frame.hasQuantified) parent.hasQuantified = true;
      if (parent.atoms === 0 && frame.startsQuantified) parent.startsQuantified = true;
      markAtom({ isGroup: true, frame });
      i += 1;
    } else if (c === '|') {
      top().hasAlternation = true;
      last = null;
      prevQuant = null;
      i += 1;
    } else {
      const q = isQuantifierAt(pattern, i);
      if (q) {
        const frame = top();
        if (last) {
          const atom = last as { isGroup: boolean; frame?: GroupFrame };
          if (atom.isGroup && atom.frame?.lookaround) return false;
          if (!atom.isGroup && lastSrc !== null && q.unbounded) {
            if (pendingPrev !== null && (pendingPrev === lastSrc || isWide(pendingPrev) || isWide(lastSrc))) return false;
            prevQuant = lastSrc;
          }
          if (atom.isGroup && atom.frame && q.unbounded) {
            const inner = atom.frame;
            if (inner.hasAlternation) return false;
            if (inner.hasQuantified && (inner.startsQuantified || inner.atoms <= 1)) return false;
          }
          if (q.unbounded || q.len > 0) {
            frame.hasQuantified = true;
            if (frame.atoms === 1) frame.startsQuantified = true;
          }
        }
        last = null;
        i += q.len;
      } else {
        markAtom({ isGroup: false }, c);
        i += 1;
      }
    }
  }
  return stack.length === 1;
}

// ---------------------------------------------------------------------------
// Field validator registry
// ---------------------------------------------------------------------------

export type CustomFieldValidatorFactory = (field: CustomFieldDefinition, compileChild: (fields: readonly CustomFieldDefinition[]) => z.ZodType) => z.ZodType;

const registry = new Map<string, CustomFieldValidatorFactory>();
const BUILTIN = new Set<string>(BUILTIN_CUSTOM_FIELD_TYPES);

export function registerCustomFieldValidator(type: string, factory: CustomFieldValidatorFactory): void {
  if (typeof type !== 'string' || !type) throw new SchemaCompilationError('Field validator type is required.');
  if (!BUILTIN.has(type) && !/^ext:[a-z][a-z0-9-]{0,31}:[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(type)) {
    throw new SchemaCompilationError(`Custom field validators must use the ext:<namespace>:<type> form, got "${type}".`);
  }
  if (typeof factory !== 'function') throw new SchemaCompilationError('Field validator factory must be a function.');
  registry.set(type, factory);
}

export function hasCustomFieldValidator(type: string): boolean {
  return registry.has(type);
}

export function listRegisteredCustomFieldValidators(): string[] {
  return [...registry.keys()].sort();
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function hasUnsafeKeys(v: unknown, depth = 0): boolean {
  if (depth > 64) return true;
  if (Array.isArray(v)) return v.some((x) => hasUnsafeKeys(x, depth + 1));
  if (typeof v === 'object' && v !== null) {
    if (!isPlainObject(v)) return true;
    return Object.keys(v).some((k) => PROTOTYPE_KEYS.has(k) || hasUnsafeKeys(v[k], depth + 1));
  }
  return typeof v === 'bigint' || typeof v === 'function' || typeof v === 'symbol';
}

const jsonSafe = z.unknown().refine((v) => v !== undefined && !hasUnsafeKeys(v), 'Expected JSON-safe data');
const idSchema = z.union([z.string().min(1).max(128), z.number().int()]);
const optionValues = (field: CustomFieldDefinition): [string, ...string[]] => {
  const values = (field.options ?? []).map((o) => o.value);
  if (values.length === 0) throw new SchemaCompilationError(`Field "${field.name}" needs at least one option.`);
  return values as [string, ...string[]];
};

function textSchema(field: CustomFieldDefinition): z.ZodType {
  const v = field.validation ?? {};
  let s: z.ZodString = z.string();
  if (v.minLength !== undefined) s = s.min(v.minLength);
  if (v.maxLength !== undefined) s = s.max(v.maxLength);
  if (v.format === 'email') s = s.regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Invalid email address');
  if (v.format === 'url') s = s.regex(/^https?:\/\/[^\s]+$/i, 'Invalid URL');
  if (v.pattern !== undefined) {
    if (!isSafeRegexPattern(v.pattern)) throw new SchemaCompilationError(`Field "${field.name}" has an unsafe pattern.`);
    s = s.regex(new RegExp(v.pattern), 'Does not match the required pattern');
  }
  return s;
}

registerCustomFieldValidator('text', textSchema);
registerCustomFieldValidator('textarea', textSchema);
registerCustomFieldValidator('number', (field) => {
  let s = z.number().finite();
  if (field.validation?.min !== undefined) s = s.min(field.validation.min);
  if (field.validation?.max !== undefined) s = s.max(field.validation.max);
  return s;
});
registerCustomFieldValidator('boolean', () => z.boolean());
registerCustomFieldValidator('date', () =>
  z.string().refine((v) => /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v)), 'Expected an ISO date'),
);
registerCustomFieldValidator('select', (field) => z.enum(optionValues(field)));
registerCustomFieldValidator('radio', (field) => z.enum(optionValues(field)));
registerCustomFieldValidator('checkboxGroup', (field) => z.array(z.enum(optionValues(field))).max(10_000));
registerCustomFieldValidator('tags', () => z.array(z.string().min(1).max(100)).max(1000));
registerCustomFieldValidator('richText', () =>
  z.union([z.string(), z.record(z.string(), z.unknown()).refine((v) => !hasUnsafeKeys(v), 'Invalid rich text')]),
);
registerCustomFieldValidator('relationship', (field) => (field.hasMany ? z.array(idSchema).max(1000) : idSchema));
registerCustomFieldValidator('upload', (field) => (field.hasMany ? z.array(idSchema).max(1000) : idSchema));
registerCustomFieldValidator('array', (field, compileChild) => z.array(compileChild(field.fields ?? [])));
registerCustomFieldValidator('json', () => jsonSafe);

// ---------------------------------------------------------------------------
// Compilation
// ---------------------------------------------------------------------------

export interface CompilableCustomSchema {
  id?: string | number;
  slug?: string;
  schemaVersion?: number;
  updatedAt?: string | Date;
  fields: readonly CustomFieldDefinition[];
}

export interface CustomEntryFieldError {
  path: string;
  message: string;
}

export type CustomEntryValidationResult =
  | { success: true; data: Record<string, unknown> }
  | { success: false; errors: CustomEntryFieldError[] };

export interface CompileOptions {
  maxBytes?: number;
  maxDepth?: number;
}

export interface CompiledCustomSchema {
  readonly cacheKey: string;
  readonly id?: string | number;
  readonly slug?: string;
  validate(data: unknown): CustomEntryValidationResult;
  validatePartial(data: unknown): CustomEntryValidationResult;
}

function buildObject(fields: readonly CustomFieldDefinition[]): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  const reserved = new Set(RESERVED_SYSTEM_AND_PROTOTYPE_KEYS);
  for (const field of fields) {
    if (reserved.has(field.name) || PROTOTYPE_KEYS.has(field.name)) {
      throw new SchemaCompilationError(`Field name "${field.name}" is reserved.`);
    }
    const factory = registry.get(field.type);
    if (!factory) throw new SchemaCompilationError(`No validator is registered for field type "${field.type}".`);
    let s = factory(field, buildObject);
    const required = field.required === true || field.validation?.required === true;
    if (!required) s = s.nullable().optional();
    shape[field.name] = s;
  }
  return z.strictObject(shape);
}

function depthOf(v: unknown, depth = 0, limit = 64): number {
  if (depth > limit) return depth;
  if (Array.isArray(v)) return v.reduce<number>((m, x) => Math.max(m, depthOf(x, depth + 1, limit)), depth + 1);
  if (typeof v === 'object' && v !== null) {
    return Object.values(v).reduce<number>((m, x) => Math.max(m, depthOf(x, depth + 1, limit)), depth + 1);
  }
  return depth;
}

function preflight(data: unknown, opts: Required<CompileOptions>): CustomEntryFieldError[] | null {
  if (!isPlainObject(data)) return [{ path: '', message: 'Expected an object' }];
  if (hasUnsafeKeys(data)) return [{ path: '', message: 'Payload contains reserved or unsafe keys' }];
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(data), 'utf8');
  } catch {
    return [{ path: '', message: 'Payload is not serializable' }];
  }
  if (bytes > opts.maxBytes) return [{ path: '', message: `Payload exceeds ${opts.maxBytes} bytes` }];
  if (depthOf(data, 0, opts.maxDepth + 1) > opts.maxDepth) return [{ path: '', message: `Payload is nested deeper than ${opts.maxDepth}` }];
  return null;
}

function toErrors(error: z.ZodError): CustomEntryFieldError[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join('.') || ((issue as { keys?: string[] }).keys ?? []).join(','),
    message: issue.message,
  }));
}

const revisionOf = (s: CompilableCustomSchema) => {
  const updated = s.updatedAt instanceof Date ? s.updatedAt.toISOString() : String(s.updatedAt ?? '');
  return `${String(s.id ?? s.slug ?? 'anonymous')}:${Number(s.schemaVersion ?? 0)}:${updated}`;
};

/** Compiles a schema without caching. Throws `SchemaCompilationError` on unsafe or unknown definitions. */
export function compileCustomSchema(schema: CompilableCustomSchema, options: CompileOptions = {}): CompiledCustomSchema {
  if (!schema || !Array.isArray(schema.fields)) throw new SchemaCompilationError('Schema fields are required.');
  const opts: Required<CompileOptions> = {
    maxBytes: options.maxBytes ?? DEFAULT_MAX_ENTRY_BYTES,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_ENTRY_DEPTH,
  };
  const full = buildObject(schema.fields);
  const partial = full.partial();
  const run = (zs: z.ZodType, data: unknown): CustomEntryValidationResult => {
    const pre = preflight(data, opts);
    if (pre) return { success: false, errors: pre };
    const res = zs.safeParse(data);
    return res.success ? { success: true, data: res.data as Record<string, unknown> } : { success: false, errors: toErrors(res.error) };
  };
  return {
    cacheKey: revisionOf(schema),
    id: schema.id,
    slug: schema.slug,
    validate: (data) => run(full, data),
    validatePartial: (data) => run(partial, data),
  };
}

export interface ZodSchemaCompilerOptions {
  maxEntries?: number;
}

/** LRU-cached compiler keyed by schema revision, with secondary indexes by id and slug. */
export class ZodSchemaCompiler {
  private readonly maxEntries: number;
  private readonly cache = new Map<string, CompiledCustomSchema>();
  private readonly byId = new Map<string, Set<string>>();
  private readonly bySlug = new Map<string, Set<string>>();

  constructor(options: ZodSchemaCompilerOptions = {}) {
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_SCHEMA_CACHE_ENTRIES);
  }

  get size(): number {
    return this.cache.size;
  }

  compile(schema: CompilableCustomSchema, options?: CompileOptions): CompiledCustomSchema {
    const key = revisionOf(schema) + (options ? `:${options.maxBytes ?? ''}:${options.maxDepth ?? ''}` : '');
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const compiled = compileCustomSchema(schema, options);
    if (schema.id !== undefined) this.invalidate(String(schema.id));
    this.cache.set(key, compiled);
    this.index(this.byId, schema.id, key);
    this.index(this.bySlug, schema.slug, key);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value as string;
      this.evict(oldest);
    }
    return compiled;
  }

  /** Evicts by id or slug, or everything when called with no argument. */
  invalidate(target?: string | number): void {
    if (target === undefined || target === null) {
      this.reset();
      return;
    }
    const t = String(target);
    for (const key of [...(this.byId.get(t) ?? []), ...(this.bySlug.get(t) ?? [])]) this.evict(key);
  }

  reset(): void {
    this.cache.clear();
    this.byId.clear();
    this.bySlug.clear();
  }

  private index(map: Map<string, Set<string>>, value: unknown, key: string): void {
    if (value === undefined || value === null) return;
    const k = String(value);
    const set = map.get(k) ?? new Set<string>();
    set.add(key);
    map.set(k, set);
  }

  private evict(key: string): void {
    const entry = this.cache.get(key);
    this.cache.delete(key);
    if (!entry) return;
    for (const [map, v] of [[this.byId, entry.id], [this.bySlug, entry.slug]] as const) {
      if (v === undefined) continue;
      const set = map.get(String(v));
      set?.delete(key);
      if (set && set.size === 0) map.delete(String(v));
    }
  }
}

export const schemaCompiler = new ZodSchemaCompiler();

export function invalidateSchemaCache(target?: string | number): void {
  schemaCompiler.invalidate(target);
}

export function resetSchemaCompilerCache(): void {
  schemaCompiler.reset();
}
