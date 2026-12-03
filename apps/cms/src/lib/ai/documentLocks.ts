import type { Payload } from 'payload';

export const DEFAULT_DOCUMENT_LOCK_DURATION_SECONDS = 300;
export const LOCKED_DOCUMENTS_COLLECTION_SLUG = 'payload-locked-documents';

export interface DocumentLockCheckInput {
  payload: Payload;
  collection: string;
  docId: string | number;
  actorId?: string | number | null;
}

export class DocumentLockedError extends Error {
  readonly status = 423;
  readonly code = 'DOCUMENT_LOCKED';
  constructor(message = 'This document is being edited by another user and is locked.') {
    super(message);
    this.name = 'DocumentLockedError';
  }
}

type LooseRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is LooseRecord => typeof v === 'object' && v !== null;

/** Reads the owner id from a lock row. Handles `{ relationTo, value }`, a populated user, and a bare id. */
function lockOwnerId(lock: LooseRecord): string | undefined {
  const user = lock.user;
  if (user === undefined || user === null) return undefined;
  if (typeof user === 'string' || typeof user === 'number') return String(user);
  if (!isRecord(user)) return undefined;
  const value = user.value;
  if (isRecord(value) && (typeof value.id === 'string' || typeof value.id === 'number')) return String(value.id);
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  if (typeof user.id === 'string' || typeof user.id === 'number') return String(user.id);
  return undefined;
}

/** Lock duration in seconds from the collection config. `false` means locking is off for it. */
function lockDurationSeconds(payload: Payload, collection: string): number | null {
  const config = (payload as unknown as { collections?: Record<string, { config?: LooseRecord }> }).collections?.[collection]
    ?.config;
  const setting = config?.lockDocuments;
  if (setting === false) return null;
  if (isRecord(setting) && typeof setting.duration === 'number' && setting.duration > 0) return setting.duration;
  return DEFAULT_DOCUMENT_LOCK_DURATION_SECONDS;
}

/**
 * Throws `DocumentLockedError` when another user holds an unexpired lock on the document.
 * Always queries the database so every worker sees the same lock state.
 */
export async function assertDocumentNotLocked(input: DocumentLockCheckInput): Promise<void> {
  const { payload, collection, docId, actorId } = input;
  const duration = lockDurationSeconds(payload, collection);
  if (duration === null) return;

  const result = await (payload as unknown as { find: (args: LooseRecord) => Promise<{ docs: LooseRecord[] }> }).find({
    collection: LOCKED_DOCUMENTS_COLLECTION_SLUG,
    where: {
      and: [{ 'document.relationTo': { equals: collection } }, { 'document.value': { equals: docId } }],
    },
    depth: 0,
    limit: 50,
    pagination: false,
  });

  const now = Date.now();
  const actor = actorId === undefined || actorId === null ? undefined : String(actorId);
  for (const lock of result.docs ?? []) {
    const updatedAt = typeof lock.updatedAt === 'string' || lock.updatedAt instanceof Date ? new Date(lock.updatedAt).getTime() : NaN;
    // A lock row without a readable timestamp cannot be proven expired, so it counts as active.
    const expired = Number.isFinite(updatedAt) && now - updatedAt > duration * 1000;
    if (expired) continue;
    const owner = lockOwnerId(lock);
    if (actor !== undefined && owner === actor) continue;
    throw new DocumentLockedError();
  }
}
