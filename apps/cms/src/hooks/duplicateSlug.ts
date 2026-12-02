import { randomBytes } from 'node:crypto';
import type { CollectionBeforeOperationHook, FieldHook } from 'payload';

export const MAX_DUPLICATE_SLUG_LENGTH = 180;
export const MAX_DUPLICATE_RETRY_ATTEMPTS = 5;

/** Trailing `-copy` or `-copy-<entropy>` chain, where entropy is 4 to 16 lowercase alphanumerics. */
const COPY_CHAIN = /(?:-copy(?:-[a-z0-9]{4,16})?)+$/i;

function freshSuffix(attempt: number): string {
  // 6 hex chars on the first attempt, 2 more per retry.
  return randomBytes(3 + Math.max(0, Math.floor(attempt))).toString('hex');
}

/**
 * Builds a collision-resistant copy slug. Strips any trailing `-copy` / `-copy-<suffix>` chain,
 * defaults an empty base to `item`, and caps the result at 180 characters.
 */
export function buildCopySlugCandidate(base: unknown, attempt = 0, suffix?: string): string {
  let root = typeof base === 'string' ? base.trim() : '';
  root = root.replace(COPY_CHAIN, '').replace(/^\/+|\/+$/g, '');
  if (root === '') root = 'item';

  const entropy = (suffix ?? freshSuffix(attempt)).replace(/[^a-z0-9]/gi, '').toLowerCase() || freshSuffix(attempt);
  const tail = `-copy-${entropy}`;
  const room = Math.max(1, MAX_DUPLICATE_SLUG_LENGTH - tail.length);
  const head = root.length > room ? root.slice(0, room).replace(/[-/]+$/, '') || 'item' : root;
  return `${head}${tail}`.slice(0, MAX_DUPLICATE_SLUG_LENGTH);
}

const MAX_CAUSE_DEPTH = 8;

function matchesUnique(err: Record<string, unknown>): boolean {
  const code = typeof err.code === 'string' ? err.code : undefined;
  const message = typeof err.message === 'string' ? err.message : '';
  if (code === '23505') return true;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE') return true;
  if (code === 'SQLITE_CONSTRAINT' && /UNIQUE/i.test(message)) return true;
  if (typeof err.rawCode === 'number' && err.rawCode === 2067) return true;
  return false;
}

/** True for SQLite unique and PostgreSQL `23505` violations anywhere in `cause`, `originalError` and `errors`. */
export function isUniqueSlugConstraintError(err: unknown): boolean {
  const seen = new Set<unknown>();
  const walk = (node: unknown, depth: number): boolean => {
    if (!node || typeof node !== 'object' || depth > MAX_CAUSE_DEPTH || seen.has(node)) return false;
    seen.add(node);
    const e = node as Record<string, unknown>;
    if (matchesUnique(e)) return true;
    if (walk(e.cause, depth + 1) || walk(e.originalError, depth + 1)) return true;
    return Array.isArray(e.errors) && e.errors.some((child) => walk(child, depth + 1));
  };
  return walk(err, 0);
}

/**
 * `beforeDuplicate` field hook for `slug`. Never reads the database: uniqueness is enforced by
 * the DB unique index and `duplicateWithUniqueSlugRetry`. Returns the slug when used as a field
 * hook, or the mutated data object when called collection-style without a `value`.
 */
export const ensureUniqueDuplicateSlug: FieldHook = (args) => {
  const a = args as unknown as {
    value?: unknown;
    siblingData?: Record<string, unknown>;
    data?: Record<string, unknown>;
  };
  const target = a.siblingData ?? a.data;
  if (target && typeof target === 'object') target._status = 'draft';
  const source = typeof a.value === 'string' ? a.value : target?.slug;
  const slug = buildCopySlugCandidate(source);
  if (typeof a.value === 'string' || a.value === undefined) {
    if (a.value === undefined && target) {
      target.slug = slug;
      return target as never;
    }
    return slug;
  }
  return slug;
};

/** Forces drafts on duplicate-create so `payload.duplicate()` never publishes a copy. */
export const forceDuplicateDraftBeforeOperation: CollectionBeforeOperationHook = ({ args, operation }) => {
  const a = args as Record<string, unknown> | undefined;
  if (!a || operation !== 'create' || a.duplicateFromID === undefined || a.duplicateFromID === null) return args;
  a.draft = true;
  const data = (a.data && typeof a.data === 'object' ? a.data : {}) as Record<string, unknown>;
  data._status = 'draft';
  a.data = data;
  return args;
};

export interface DuplicateWithUniqueSlugRetryArgs {
  payload: { duplicate: (args: any) => Promise<any> };
  collection: string;
  id: string | number;
  req?: { transactionID?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

/** Calls `payload.duplicate` up to 5 times, retrying only on unique-constraint collisions. */
export async function duplicateWithUniqueSlugRetry<T = unknown>(args: DuplicateWithUniqueSlugRetryArgs): Promise<T> {
  const { payload, ...rest } = args;
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_DUPLICATE_RETRY_ATTEMPTS; attempt += 1) {
    if (attempt > 0 && rest.req && rest.req.transactionID !== undefined) {
      // A failed 23505 aborts the open PostgreSQL transaction (25P02); start clean.
      rest.req.transactionID = undefined;
    }
    try {
      return (await payload.duplicate({ draft: true, ...rest })) as T;
    } catch (err) {
      lastError = err;
      if (!isUniqueSlugConstraintError(err)) throw err;
    }
  }
  throw lastError;
}
