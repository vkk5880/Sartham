import type { Payload } from 'payload';
import { isEditorOrAdmin, type AuthUser } from '@/lib/auth/access';
import { purgeGateway } from '@/hooks/purgeGateway';
import { NonPrimaryWriterError, QuiescingError, isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';

/** The only collections an AI batch may write to or be rolled back from. Never built from user input. */
export const ROLLBACK_COLLECTIONS = ['pages', 'posts', 'custom_entries'] as const;
export type RollbackTargetCollection = (typeof ROLLBACK_COLLECTIONS)[number];

const VERSIONED_COLLECTIONS: readonly string[] = ['pages', 'posts'];
const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 100;
const MAX_BATCH_ITEMS = 500;
const MAX_VERSION_SCAN = 100;
const MAX_AUDIT_SCAN_PAGES = 20;
const AUDIT_SCAN_PAGE_SIZE = 500;
const REDACTED_MARKER = '[REDACTED]';
const BATCH_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'id', 'aiBatchId']);

type RollbackStatus = 400 | 403 | 404 | 409 | 500;

export class RollbackError extends Error {
  readonly status: RollbackStatus;
  readonly code: string;
  constructor(status: RollbackStatus, code: string, message: string) {
    super(message);
    this.name = 'RollbackError';
    this.status = status;
    this.code = code;
  }
}

type PurgeFn = typeof purgeGateway;
type Rec = Record<string, unknown>;

export interface RollbackAIBatchOptions {
  payload: Payload;
  aiBatchId: string;
  actorId: string | number;
  ipAddress?: string;
  purgeGatewayFn?: PurgeFn;
}

export interface RollbackRestoredDocument {
  collection: RollbackTargetCollection;
  documentId: string;
  changedFields: string[];
  /** True when the batch created the document and rollback removed it. */
  deleted: boolean;
}

export interface RollbackSkippedDocument {
  collection: RollbackTargetCollection;
  documentId: string;
  event: 'skipped_human_edited' | 'skipped_snapshot_unavailable';
  reason: string;
}

export interface RollbackAIBatchResult {
  aiBatchId: string;
  restoredCount: number;
  skippedHumanEditedCount: number;
  durationMs: number;
  /** Document ids (without collection) of every skipped document. `skippedDocuments` carries the collection. */
  skippedIds: string[];
  restoredDocuments: RollbackRestoredDocument[];
  skippedDocuments: RollbackSkippedDocument[];
  auditLogIds: Array<string | number>;
  purged: boolean;
}

export interface ReviewPendingBatchOptions {
  payload: Payload;
  approvalId: string | number;
  reviewerUser: AuthUser | Rec;
  reviewNotes?: string;
  ipAddress?: string;
  purgeGatewayFn?: PurgeFn;
}

export interface ApprovePendingBatchResult {
  approvalId: string | number;
  aiBatchId: string;
  status: 'approved';
  appliedCount: number;
  collection: RollbackTargetCollection;
  appliedDocIds: string[];
  auditLogIds: Array<string | number>;
  purged: boolean;
}

export interface RejectPendingBatchResult {
  approvalId: string | number;
  aiBatchId: string;
  status: 'rejected';
  auditLogIds: Array<string | number>;
}

export interface AIBatchCheckpointDiff {
  field: string;
  before: unknown;
  after: unknown;
}

export interface AIBatchDocumentEntry {
  collection: string;
  documentId: string;
  action: 'create' | 'update' | 'staged';
  changedFields: string[];
  /** For staged (`pending_review`) batches `before` is the current live value, or `null` when unknown. */
  checkpoints: AIBatchCheckpointDiff[];
  status?: string;
  /** Set once a rollback ran: what happened to this document. */
  rollbackEvent?: 'restored' | 'skipped_human_edited' | 'skipped_snapshot_unavailable';
  rollbackReason?: string;
}

export interface AIBatchTraceSpanSummary {
  id: string;
  name: string;
  status: 'ok' | 'skipped' | 'pending' | 'rejected';
  startedAt: string;
  durationMs?: number;
  detail?: string;
}

export interface AIBatchPendingApprovalInfo {
  approvalId: string | number;
  status: 'pending_review' | 'approved' | 'rejected';
  targetCollection: string;
  itemCount: number;
  title: string;
}

export interface AIBatchSummary {
  aiBatchId: string;
  status: 'applied' | 'pending_review' | 'rolled_back' | 'rejected';
  source: string;
  operation?: string;
  createdAt: string;
  updatedAt: string;
  documents: AIBatchDocumentEntry[];
  traceSpans: AIBatchTraceSpanSummary[];
  pendingApproval?: AIBatchPendingApprovalInfo;
  rollback?: { restoredCount: number; skippedHumanEditedCount: number; durationMs: number; at: string };
}

export interface ListAIBatchSummariesOptions {
  limit?: number;
  focusBatchId?: string;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Loose Local API surface. Collection slugs are whitelisted before they reach it. */
interface LocalApi {
  db: {
    beginTransaction: () => Promise<string | number | null | undefined>;
    commitTransaction: (id: string | number) => Promise<unknown>;
    rollbackTransaction: (id: string | number) => Promise<unknown>;
  };
  find: (args: Rec) => Promise<{ docs: Rec[] }>;
  findByID: (args: Rec) => Promise<Rec>;
  findVersions: (args: Rec) => Promise<{ docs: Rec[] }>;
  create: (args: Rec) => Promise<Rec>;
  update: (args: Rec) => Promise<Rec>;
  delete: (args: Rec) => Promise<Rec>;
}

const asApi = (payload: Payload): LocalApi => payload as unknown as LocalApi;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const isTargetCollection = (v: unknown): v is RollbackTargetCollection =>
  typeof v === 'string' && (ROLLBACK_COLLECTIONS as readonly string[]).includes(v);

export function sanitizeBatchIdQueryParam(rawValue: string | string[] | undefined): string | undefined {
  const first = Array.isArray(rawValue) ? rawValue[0] : rawValue;
  if (typeof first !== 'string') return undefined;
  const trimmed = first.trim();
  return BATCH_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

function deepEqual(a: unknown, b: unknown): boolean {
  const x = a === undefined ? null : a;
  const y = b === undefined ? null : b;
  if (x === y) return true;
  if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false;
  if (Array.isArray(x) !== Array.isArray(y)) return false;
  if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => deepEqual(v, y[i]));
  const xr = x as Rec;
  const yr = y as Rec;
  const keys = new Set([...Object.keys(xr), ...Object.keys(yr)]);
  for (const key of keys) if (!deepEqual(xr[key], yr[key])) return false;
  return true;
}

function containsRedacted(value: unknown): boolean {
  if (value === REDACTED_MARKER) return true;
  if (Array.isArray(value)) return value.some(containsRedacted);
  if (isRec(value)) return Object.values(value).some(containsRedacted);
  return false;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));
const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

function toRollbackError(error: unknown): RollbackError {
  if (error instanceof RollbackError) return error;
  if (error instanceof QuiescingError) return new RollbackError(409, 'NODE_QUIESCING', error.message);
  if (error instanceof NonPrimaryWriterError) return new RollbackError(409, 'NON_PRIMARY_WRITER', error.message);
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 400 || status === 403 || status === 404 || status === 409) {
    const message = error instanceof Error ? error.message : 'Request failed.';
    return new RollbackError(status, status === 404 ? 'NOT_FOUND' : status === 403 ? 'FORBIDDEN' : 'REQUEST_FAILED', message);
  }
  if (status === 503) return new RollbackError(409, 'NODE_QUIESCING', 'This node is draining and no longer accepts writes.');
  return new RollbackError(500, 'ROLLBACK_FAILED', 'The AI batch operation failed and was rolled back.');
}

interface TxScope {
  /** Fresh request object per Local API call, carrying the shared transaction. */
  req: (extra?: Rec) => Rec;
}

async function inTransaction<T>(payload: Payload, context: Rec, fn: (scope: TxScope) => Promise<T>): Promise<T> {
  const api = asApi(payload);
  const txId = await api.db.beginTransaction();
  const scope: TxScope = {
    req: (extra = {}) => ({
      ...(txId !== null && txId !== undefined ? { transactionID: txId } : {}),
      context: { ...context, ...extra },
    }),
  };
  try {
    const result = await fn(scope);
    if (txId !== null && txId !== undefined) await api.db.commitTransaction(txId);
    return result;
  } catch (error) {
    if (txId !== null && txId !== undefined) await api.db.rollbackTransaction(txId).catch(() => undefined);
    throw error;
  }
}

async function writeAuditRow(
  api: LocalApi,
  scope: TxScope,
  row: {
    action: 'create' | 'update' | 'rollback';
    entityCollection?: string;
    documentId?: string;
    aiBatchId: string;
    diffJson: Rec;
    ipAddress?: string;
    user?: unknown;
  },
): Promise<string | number> {
  // Audit rows are an immutable system log: admin-only create access is satisfied by the system write.
  const created = await api.create({
    collection: 'audit-logs',
    data: {
      action: row.action,
      entityCollection: row.entityCollection ?? '',
      documentId: row.documentId ?? '',
      aiBatchId: row.aiBatchId,
      diffJson: row.diffJson,
      ...(row.ipAddress ? { ipAddress: row.ipAddress } : {}),
    },
    ...(row.user ? { user: row.user } : {}),
    overrideAccess: true,
    depth: 0,
    req: scope.req(),
  });
  return created.id as string | number;
}

async function loadBatchAuditRows(api: LocalApi, scope: TxScope | undefined, aiBatchId: string): Promise<Rec[]> {
  const res = await api.find({
    collection: 'audit-logs',
    where: { aiBatchId: { equals: aiBatchId } },
    sort: 'id',
    pagination: false,
    depth: 0,
    overrideAccess: true,
    ...(scope ? { req: scope.req() } : {}),
  });
  return res.docs;
}

const diffKind = (row: Rec): string => (isRec(row.diffJson) ? str(row.diffJson.kind) : '');
const diffEvent = (row: Rec): string => (isRec(row.diffJson) ? str(row.diffJson.event) : '');

// ---------------------------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------------------------

interface MergedDocument {
  collection: RollbackTargetCollection;
  documentId: string;
  created: boolean;
  changedFields: string[];
  before: Rec;
  after: Rec;
  snapshotUnavailable: boolean;
}

function mergeMutationRows(rows: Rec[]): MergedDocument[] {
  const merged = new Map<string, MergedDocument>();
  for (const row of rows) {
    if (diffKind(row) !== 'ai_mutation' || !isTargetCollection(row.entityCollection)) continue;
    const diff = row.diffJson as Rec;
    const documentId = str(row.documentId);
    if (!documentId) continue;
    const key = `${row.entityCollection}:${documentId}`;
    let entry = merged.get(key);
    if (!entry) {
      entry = {
        collection: row.entityCollection,
        documentId,
        created: row.action === 'create',
        changedFields: [],
        before: {},
        after: {},
        snapshotUnavailable: false,
      };
      merged.set(key, entry);
    }
    if (diff._truncated === true) entry.snapshotUnavailable = true;
    const before = isRec(diff.before) ? diff.before : {};
    const after = isRec(diff.after) ? diff.after : {};
    for (const field of strArray(diff.changedFields)) {
      if (FORBIDDEN_KEYS.has(field)) continue;
      if (!entry.changedFields.includes(field)) {
        entry.changedFields.push(field);
        entry.before[field] = before[field] ?? null;
      }
      entry.after[field] = after[field] ?? null;
    }
    if (containsRedacted(diff.before) || containsRedacted(diff.after)) entry.snapshotUnavailable = true;
  }
  return [...merged.values()];
}

/** True when a version newer than the batch's own latest version exists and carries a different `aiBatchId`. */
async function hasForeignNewerVersion(
  api: LocalApi,
  scope: TxScope,
  collection: string,
  documentId: string,
  aiBatchId: string,
): Promise<boolean> {
  const res = await api.findVersions({
    collection,
    where: { parent: { equals: documentId } },
    sort: '-id',
    limit: MAX_VERSION_SCAN,
    depth: 0,
    overrideAccess: true,
    req: scope.req(),
  });
  let foreign = false;
  for (const version of res.docs) {
    const marker = isRec(version.version) ? version.version.aiBatchId : undefined;
    if (marker === aiBatchId) return foreign;
    foreign = true;
  }
  return false;
}

type Classification =
  | { kind: 'restore'; doc: Rec }
  | { kind: 'skip'; event: RollbackSkippedDocument['event']; reason: string };

async function classify(
  api: LocalApi,
  scope: TxScope,
  entry: MergedDocument,
  aiBatchId: string,
): Promise<Classification> {
  if (entry.snapshotUnavailable) {
    return { kind: 'skip', event: 'skipped_snapshot_unavailable', reason: 'snapshot_unavailable' };
  }
  let doc: Rec | null = null;
  try {
    doc = await api.findByID({
      collection: entry.collection,
      id: entry.documentId,
      depth: 0,
      overrideAccess: true,
      ...(VERSIONED_COLLECTIONS.includes(entry.collection) ? { draft: true } : {}),
      req: scope.req(),
    });
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status !== 404) throw error;
  }
  if (!doc) return { kind: 'skip', event: 'skipped_human_edited', reason: 'document_missing' };
  if (doc.aiBatchId !== aiBatchId) {
    return { kind: 'skip', event: 'skipped_human_edited', reason: 'ai_batch_marker_changed' };
  }
  if (
    VERSIONED_COLLECTIONS.includes(entry.collection) &&
    (await hasForeignNewerVersion(api, scope, entry.collection, entry.documentId, aiBatchId))
  ) {
    return { kind: 'skip', event: 'skipped_human_edited', reason: 'newer_version_exists' };
  }
  for (const field of entry.changedFields) {
    if (!deepEqual(doc[field], entry.after[field])) {
      return { kind: 'skip', event: 'skipped_human_edited', reason: `field_changed:${field}` };
    }
  }
  return { kind: 'restore', doc };
}

const inFlightRollbacks = new Set<string>();

export async function rollbackAIBatch(options: RollbackAIBatchOptions): Promise<RollbackAIBatchResult> {
  const { payload, actorId, ipAddress } = options;
  const aiBatchId = sanitizeBatchIdQueryParam(options.aiBatchId);
  if (!aiBatchId) throw new RollbackError(400, 'INVALID_BATCH_ID', 'aiBatchId is missing or malformed.');
  if (isQuiescing()) throw new RollbackError(409, 'NODE_QUIESCING', 'This node is draining and no longer accepts writes.');
  if (inFlightRollbacks.has(aiBatchId)) {
    throw new RollbackError(409, 'ROLLBACK_IN_PROGRESS', 'A rollback for this batch is already running.');
  }
  inFlightRollbacks.add(aiBatchId);

  const api = asApi(payload);
  const started = Date.now();
  try {
    const outcome = await trackActiveWriter(() =>
      inTransaction(payload, { systemActorId: String(actorId) }, async (scope) => {
        // Reads first, then sequential writes: a single writer on the transaction connection.
        const rows = await loadBatchAuditRows(api, scope, aiBatchId);
        const documents = mergeMutationRows(rows);
        if (documents.length === 0) throw new RollbackError(404, 'BATCH_NOT_FOUND', 'No AI mutations were recorded for this batch.');
        if (rows.some((r) => diffKind(r) === 'ai_rollback' && diffEvent(r) === 'batch_rollback')) {
          throw new RollbackError(409, 'ALREADY_ROLLED_BACK', 'This AI batch was already rolled back.');
        }

        const plans: Array<{ entry: MergedDocument; result: Classification }> = [];
        for (const entry of documents) plans.push({ entry, result: await classify(api, scope, entry, aiBatchId) });

        const restored: RollbackRestoredDocument[] = [];
        const skipped: RollbackSkippedDocument[] = [];
        const auditLogIds: Array<string | number> = [];

        for (const { entry, result } of plans) {
          if (result.kind === 'skip') {
            skipped.push({ collection: entry.collection, documentId: entry.documentId, event: result.event, reason: result.reason });
            auditLogIds.push(
              await writeAuditRow(api, scope, {
                action: 'rollback',
                entityCollection: entry.collection,
                documentId: entry.documentId,
                aiBatchId,
                ipAddress,
                diffJson: { kind: 'ai_rollback', event: result.event, reason: result.reason },
              }),
            );
            continue;
          }
          if (entry.created) {
            await api.delete({
              collection: entry.collection,
              id: entry.documentId,
              depth: 0,
              overrideAccess: true,
              req: scope.req(),
            });
          } else {
            const data: Rec = {};
            if (typeof result.doc._status === 'string') data._status = result.doc._status;
            for (const field of entry.changedFields) data[field] = entry.before[field] ?? null;
            data.aiBatchId = null;
            await api.update({
              collection: entry.collection,
              id: entry.documentId,
              data,
              depth: 0,
              overrideAccess: true,
              ...(VERSIONED_COLLECTIONS.includes(entry.collection) ? { draft: data._status === 'draft' } : {}),
              req: scope.req(),
            });
          }
          restored.push({
            collection: entry.collection,
            documentId: entry.documentId,
            changedFields: [...entry.changedFields],
            deleted: entry.created,
          });
          auditLogIds.push(
            await writeAuditRow(api, scope, {
              action: 'rollback',
              entityCollection: entry.collection,
              documentId: entry.documentId,
              aiBatchId,
              ipAddress,
              diffJson: { kind: 'ai_rollback', event: 'restored', changedFields: [...entry.changedFields] },
            }),
          );
        }

        auditLogIds.push(
          await writeAuditRow(api, scope, {
            action: 'rollback',
            aiBatchId,
            ipAddress,
            diffJson: {
              kind: 'ai_rollback',
              event: 'batch_rollback',
              restoredCount: restored.length,
              skippedHumanEditedCount: skipped.length,
              durationMs: Date.now() - started,
            },
          }),
        );
        return { restored, skipped, auditLogIds };
      }),
    );

    const purged = await dispatchPurge(options.purgeGatewayFn, 'ai_batch_rollback', actorId);
    return {
      aiBatchId,
      restoredCount: outcome.restored.length,
      skippedHumanEditedCount: outcome.skipped.length,
      durationMs: Date.now() - started,
      skippedIds: outcome.skipped.map((s) => s.documentId),
      restoredDocuments: outcome.restored,
      skippedDocuments: outcome.skipped,
      auditLogIds: outcome.auditLogIds,
      purged,
    };
  } catch (error) {
    throw toRollbackError(error);
  } finally {
    inFlightRollbacks.delete(aiBatchId);
  }
}

async function dispatchPurge(fn: PurgeFn | undefined, reason: string, actorId: string | number | undefined): Promise<boolean> {
  try {
    const result = await (fn ?? purgeGateway)({
      mode: 'version_bump',
      reason,
      ...(actorId !== undefined ? { actorId: String(actorId) } : {}),
    });
    return result.ok === true;
  } catch {
    // The database change is committed; a failed cache purge is reported through `purged: false`.
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Approve / reject staged batches
// ---------------------------------------------------------------------------------------------

interface StagedItem {
  id?: string | number;
  data: Rec;
}

interface StagedBatch {
  approvalId: string | number;
  aiBatchId: string;
  collection: RollbackTargetCollection;
  source: string;
  operation: string;
  items: StagedItem[];
  row: Rec;
}

function parseStagedBatch(row: Rec): StagedBatch {
  const envelope = row.proposedChanges;
  if (!isRec(envelope) || envelope.kind !== 'ai_batch' || !Array.isArray(envelope.items)) {
    throw new RollbackError(400, 'INVALID_STAGED_BATCH', 'The approval does not hold an AI batch.');
  }
  const aiBatchId = sanitizeBatchIdQueryParam(str(row.aiBatchId));
  if (!aiBatchId) throw new RollbackError(400, 'INVALID_BATCH_ID', 'The approval has no valid aiBatchId.');
  if (!isTargetCollection(row.targetCollection)) {
    throw new RollbackError(400, 'UNSUPPORTED_COLLECTION', 'The approval targets a collection that AI batches may not write to.');
  }
  if (envelope.items.length > MAX_BATCH_ITEMS) {
    throw new RollbackError(400, 'INVALID_STAGED_BATCH', 'The staged batch has too many items.');
  }
  const items: StagedItem[] = envelope.items.map((raw: unknown) => {
    if (!isRec(raw) || !isRec(raw.data)) throw new RollbackError(400, 'INVALID_STAGED_BATCH', 'A staged item has no data object.');
    const id = raw.id;
    if (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number') {
      throw new RollbackError(400, 'INVALID_STAGED_BATCH', 'A staged item has an invalid id.');
    }
    const data: Rec = {};
    for (const [key, value] of Object.entries(raw.data)) if (!FORBIDDEN_KEYS.has(key)) data[key] = value;
    return { ...(id !== undefined && id !== null ? { id } : {}), data };
  });
  return {
    approvalId: row.id as string | number,
    aiBatchId,
    collection: row.targetCollection,
    source: str(envelope.source) || 'mcp',
    operation: str(envelope.operation),
    items,
    row,
  };
}

function assertReviewer(user: unknown): void {
  if (!isEditorOrAdmin({ req: { user } as never })) {
    throw new RollbackError(403, 'FORBIDDEN', 'Only an editor or superadmin can review AI batches.');
  }
}

async function loadPending(api: LocalApi, scope: TxScope, options: ReviewPendingBatchOptions): Promise<StagedBatch> {
  let row: Rec;
  try {
    row = await api.findByID({
      collection: 'pending-approvals',
      id: options.approvalId,
      depth: 0,
      user: options.reviewerUser,
      overrideAccess: false,
      req: scope.req(),
    });
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) {
      throw new RollbackError(404, 'APPROVAL_NOT_FOUND', 'Pending approval not found.');
    }
    throw error;
  }
  if (row.status !== 'pending_review') {
    throw new RollbackError(409, 'ALREADY_REVIEWED', 'This approval is no longer pending review.');
  }
  return parseStagedBatch(row);
}

const docStatus = (doc: Rec): string | undefined =>
  typeof doc._status === 'string' ? doc._status : typeof doc.status === 'string' ? doc.status : undefined;

export async function approvePendingBatch(options: ReviewPendingBatchOptions): Promise<ApprovePendingBatchResult> {
  const { payload, reviewerUser, ipAddress } = options;
  assertReviewer(reviewerUser);
  if (isQuiescing()) throw new RollbackError(409, 'NODE_QUIESCING', 'This node is draining and no longer accepts writes.');
  const api = asApi(payload);
  try {
    const outcome = await trackActiveWriter(() =>
      inTransaction(payload, {}, async (scope) => {
        const batch = await loadPending(api, scope, options);
        const versioned = VERSIONED_COLLECTIONS.includes(batch.collection);
        // `custom_entries` is executor-only; the approval itself is the authorisation for this write.
        const extra: Rec = batch.collection === 'custom_entries' ? { viaExtExecutor: true } : {};
        const appliedDocIds: string[] = [];
        const auditLogIds: Array<string | number> = [];

        for (const item of batch.items) {
          const fields = Object.keys(item.data);
          const draft = versioned && item.data._status === 'draft';
          let before: Rec | null = null;
          let result: Rec;
          if (item.id !== undefined) {
            const current = await api.findByID({
              collection: batch.collection,
              id: item.id,
              depth: 0,
              user: reviewerUser,
              overrideAccess: false,
              ...(versioned ? { draft: true } : {}),
              req: scope.req(extra),
            });
            before = {};
            for (const field of fields) before[field] = current[field] ?? null;
            result = await api.update({
              collection: batch.collection,
              id: item.id,
              data: { ...item.data, aiBatchId: batch.aiBatchId },
              depth: 0,
              user: reviewerUser,
              overrideAccess: false,
              ...(versioned ? { draft } : {}),
              req: scope.req(extra),
            });
          } else {
            result = await api.create({
              collection: batch.collection,
              data: { ...item.data, aiBatchId: batch.aiBatchId },
              depth: 0,
              user: reviewerUser,
              overrideAccess: false,
              ...(versioned ? { draft } : {}),
              req: scope.req(extra),
            });
          }
          const documentId = str(result.id);
          const after: Rec = {};
          for (const field of fields) after[field] = result[field] ?? null;
          appliedDocIds.push(documentId);
          auditLogIds.push(
            await writeAuditRow(api, scope, {
              action: item.id !== undefined ? 'update' : 'create',
              entityCollection: batch.collection,
              documentId,
              aiBatchId: batch.aiBatchId,
              ipAddress,
              user: reviewerUser,
              diffJson: {
                kind: 'ai_mutation',
                source: batch.source,
                operation: batch.operation || (item.id !== undefined ? 'update' : 'create'),
                before,
                after,
                changedFields: fields,
                ...(docStatus(result) ? { status: docStatus(result) } : {}),
              },
            }),
          );
        }

        // The collection's own state machine stamps reviewedBy/reviewedAt and rejects any other transition.
        await api.update({
          collection: 'pending-approvals',
          id: batch.approvalId,
          data: { status: 'approved', ...(options.reviewNotes !== undefined ? { reviewNotes: options.reviewNotes } : {}) },
          depth: 0,
          user: reviewerUser,
          overrideAccess: false,
          req: scope.req(),
        });
        return { batch, appliedDocIds, auditLogIds };
      }),
    );
    const purged = await dispatchPurge(options.purgeGatewayFn, 'ai_batch_approved', reviewerUser.id as string | number | undefined);
    return {
      approvalId: outcome.batch.approvalId,
      aiBatchId: outcome.batch.aiBatchId,
      status: 'approved',
      appliedCount: outcome.appliedDocIds.length,
      collection: outcome.batch.collection,
      appliedDocIds: outcome.appliedDocIds,
      auditLogIds: outcome.auditLogIds,
      purged,
    };
  } catch (error) {
    throw toRollbackError(error);
  }
}

export async function rejectPendingBatch(options: ReviewPendingBatchOptions): Promise<RejectPendingBatchResult> {
  const { payload, reviewerUser, ipAddress } = options;
  assertReviewer(reviewerUser);
  if (isQuiescing()) throw new RollbackError(409, 'NODE_QUIESCING', 'This node is draining and no longer accepts writes.');
  const api = asApi(payload);
  try {
    return await trackActiveWriter(() =>
      inTransaction(payload, {}, async (scope): Promise<RejectPendingBatchResult> => {
        const batch = await loadPending(api, scope, options);
        await api.update({
          collection: 'pending-approvals',
          id: batch.approvalId,
          data: { status: 'rejected', ...(options.reviewNotes !== undefined ? { reviewNotes: options.reviewNotes } : {}) },
          depth: 0,
          user: reviewerUser,
          overrideAccess: false,
          req: scope.req(),
        });
        const auditId = await writeAuditRow(api, scope, {
          action: 'update',
          entityCollection: 'pending-approvals',
          documentId: str(batch.approvalId),
          aiBatchId: batch.aiBatchId,
          ipAddress,
          user: reviewerUser,
          diffJson: { kind: 'ai_review', event: 'rejected', itemCount: batch.items.length },
        });
        return { approvalId: batch.approvalId, aiBatchId: batch.aiBatchId, status: 'rejected', auditLogIds: [auditId] };
      }),
    );
  } catch (error) {
    throw toRollbackError(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------------------------

const rowTime = (row: Rec): string => str(row.createdAt) || str(row.timestamp);

function diffsFor(fields: string[], before: Rec | null, after: Rec): AIBatchCheckpointDiff[] {
  return fields.map((field) => ({ field, before: before ? (before[field] ?? null) : null, after: after[field] ?? null }));
}

function buildFromAuditRows(aiBatchId: string, rows: Rec[]): AIBatchSummary | null {
  const mutations = rows.filter((r) => diffKind(r) === 'ai_mutation' && isTargetCollection(r.entityCollection));
  const rollbacks = rows.filter((r) => diffKind(r) === 'ai_rollback');
  if (mutations.length === 0 && rollbacks.length === 0) return null;

  const documents = new Map<string, AIBatchDocumentEntry>();
  const spans: AIBatchTraceSpanSummary[] = [];
  let source = '';
  let operation: string | undefined;
  for (const row of mutations) {
    const diff = row.diffJson as Rec;
    source ||= str(diff.source);
    operation ||= str(diff.operation) || undefined;
    const fields = strArray(diff.changedFields);
    const before = isRec(diff.before) ? diff.before : null;
    const after = isRec(diff.after) ? diff.after : {};
    const key = `${row.entityCollection}:${str(row.documentId)}`;
    const existing = documents.get(key);
    if (existing) {
      for (const d of diffsFor(fields, before, after)) {
        const prior = existing.checkpoints.find((c) => c.field === d.field);
        if (prior) prior.after = d.after;
        else existing.checkpoints.push(d);
      }
      existing.changedFields = existing.checkpoints.map((c) => c.field);
      if (typeof diff.status === 'string') existing.status = diff.status;
    } else {
      documents.set(key, {
        collection: str(row.entityCollection),
        documentId: str(row.documentId),
        action: row.action === 'create' ? 'create' : 'update',
        changedFields: fields,
        checkpoints: diffsFor(fields, before, after),
        ...(typeof diff.status === 'string' ? { status: diff.status } : {}),
      });
    }
    spans.push({
      id: `audit-${str(row.id)}`,
      name: `${str(row.entityCollection)}:${str(row.action)}`,
      status: 'ok',
      startedAt: rowTime(row),
      detail: `${str(diff.source)} ${str(diff.operation)}`.trim(),
    });
  }

  let rollback: AIBatchSummary['rollback'];
  for (const row of rollbacks) {
    const diff = row.diffJson as Rec;
    const event = str(diff.event);
    if (event === 'batch_rollback') {
      rollback = {
        restoredCount: Number(diff.restoredCount) || 0,
        skippedHumanEditedCount: Number(diff.skippedHumanEditedCount) || 0,
        durationMs: Number(diff.durationMs) || 0,
        at: rowTime(row),
      };
      spans.push({ id: `audit-${str(row.id)}`, name: 'rollback', status: 'ok', startedAt: rowTime(row), durationMs: rollback.durationMs });
      continue;
    }
    const entry = documents.get(`${str(row.entityCollection)}:${str(row.documentId)}`);
    if (entry && (event === 'restored' || event === 'skipped_human_edited' || event === 'skipped_snapshot_unavailable')) {
      entry.rollbackEvent = event;
      if (typeof diff.reason === 'string') entry.rollbackReason = diff.reason;
    }
    spans.push({
      id: `audit-${str(row.id)}`,
      name: `rollback:${event}`,
      status: event === 'restored' ? 'ok' : 'skipped',
      startedAt: rowTime(row),
      ...(typeof diff.reason === 'string' ? { detail: diff.reason } : {}),
    });
  }

  const times = rows.map(rowTime).filter(Boolean).sort();
  return {
    aiBatchId,
    status: rollback ? 'rolled_back' : 'applied',
    source: source || 'unknown',
    ...(operation ? { operation } : {}),
    createdAt: times[0] ?? '',
    updatedAt: times[times.length - 1] ?? '',
    documents: [...documents.values()],
    traceSpans: spans,
    ...(rollback ? { rollback } : {}),
  };
}

async function stagedDocuments(api: LocalApi, staged: StagedBatch): Promise<AIBatchDocumentEntry[]> {
  const ids = staged.items.filter((i) => i.id !== undefined).map((i) => i.id as string | number);
  const current = new Map<string, Rec>();
  if (ids.length > 0) {
    try {
      const res = await api.find({
        collection: staged.collection,
        where: { id: { in: ids } },
        pagination: false,
        depth: 0,
        overrideAccess: true,
      });
      for (const doc of res.docs) current.set(str(doc.id), doc);
    } catch {
      // `before` stays unknown (null) when the live documents cannot be read.
    }
  }
  return staged.items.map((item, index) => {
    const fields = Object.keys(item.data);
    const live = item.id !== undefined ? (current.get(str(item.id)) ?? null) : null;
    return {
      collection: staged.collection,
      documentId: item.id !== undefined ? str(item.id) : `new-${index + 1}`,
      action: 'staged',
      changedFields: fields,
      checkpoints: diffsFor(fields, live, item.data),
    };
  });
}

export async function listAIBatchSummaries(payload: Payload, options: ListAIBatchSummariesOptions = {}): Promise<AIBatchSummary[]> {
  const api = asApi(payload);
  const rawLimit = Number(options.limit);
  const limit = Number.isFinite(rawLimit) ? Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(rawLimit))) : DEFAULT_LIST_LIMIT;
  const focus = sanitizeBatchIdQueryParam(options.focusBatchId);

  // Discover the newest distinct batch ids from audit rows and staged approvals.
  const latest = new Map<string, string>();
  const add = (id: string, at: string) => {
    if (!id) return;
    const prior = latest.get(id);
    if (prior === undefined || at > prior) latest.set(id, at);
  };
  for (let page = 1; page <= MAX_AUDIT_SCAN_PAGES && latest.size < limit; page += 1) {
    const res = await api.find({
      collection: 'audit-logs',
      where: { aiBatchId: { exists: true } },
      sort: '-id',
      limit: AUDIT_SCAN_PAGE_SIZE,
      page,
      depth: 0,
      overrideAccess: true,
    });
    for (const row of res.docs) if (diffKind(row).startsWith('ai_')) add(str(row.aiBatchId), rowTime(row));
    if (res.docs.length < AUDIT_SCAN_PAGE_SIZE) break;
  }
  const approvals = await api.find({
    collection: 'pending-approvals',
    where: { aiBatchId: { exists: true } },
    sort: '-id',
    limit,
    depth: 0,
    overrideAccess: true,
  });
  for (const row of approvals.docs) add(str(row.aiBatchId), rowTime(row));
  const ids = [...latest.entries()].sort((a, b) => (a[1] < b[1] ? 1 : a[1] > b[1] ? -1 : 0)).map(([id]) => id);

  const selected = ids.slice(0, limit);
  if (focus && !selected.includes(focus)) {
    selected.unshift(focus);
    if (selected.length > limit) selected.length = limit;
  }
  if (selected.length === 0) return [];

  const rowsRes = await api.find({
    collection: 'audit-logs',
    where: { aiBatchId: { in: selected } },
    sort: 'id',
    pagination: false,
    depth: 0,
    overrideAccess: true,
  });
  const rowsByBatch = new Map<string, Rec[]>();
  for (const row of rowsRes.docs) {
    const key = str(row.aiBatchId);
    const list = rowsByBatch.get(key);
    if (list) list.push(row);
    else rowsByBatch.set(key, [row]);
  }
  const approvalRes = await api.find({
    collection: 'pending-approvals',
    where: { aiBatchId: { in: selected } },
    sort: '-id',
    pagination: false,
    depth: 0,
    overrideAccess: true,
  });
  const approvalByBatch = new Map<string, Rec>();
  for (const row of approvalRes.docs) {
    const key = str(row.aiBatchId);
    // Prefer a pending row, then the newest.
    const prior = approvalByBatch.get(key);
    if (!prior || (prior.status !== 'pending_review' && row.status === 'pending_review')) approvalByBatch.set(key, row);
  }

  const summaries: AIBatchSummary[] = [];
  for (const aiBatchId of selected) {
    const base = buildFromAuditRows(aiBatchId, rowsByBatch.get(aiBatchId) ?? []);
    const approval = approvalByBatch.get(aiBatchId);
    let summary = base;
    if (approval) {
      let itemCount = 0;
      let staged: StagedBatch | null = null;
      try {
        staged = parseStagedBatch(approval);
        itemCount = staged.items.length;
      } catch {
        const envelope = approval.proposedChanges;
        itemCount = isRec(envelope) && Array.isArray(envelope.items) ? envelope.items.length : 0;
      }
      const approvalStatus = approval.status === 'approved' || approval.status === 'rejected' ? approval.status : 'pending_review';
      const info: AIBatchPendingApprovalInfo = {
        approvalId: approval.id as string | number,
        status: approvalStatus,
        targetCollection: str(approval.targetCollection),
        itemCount,
        title: str(approval.title),
      };
      const createdAt = str(approval.createdAt);
      const span: AIBatchTraceSpanSummary = {
        id: `approval-${str(approval.id)}`,
        name: 'approval',
        status: approvalStatus === 'pending_review' ? 'pending' : approvalStatus === 'approved' ? 'ok' : 'rejected',
        startedAt: createdAt,
        ...(info.title ? { detail: info.title } : {}),
      };
      if (!summary) {
        summary = {
          aiBatchId,
          status: approvalStatus === 'rejected' ? 'rejected' : 'pending_review',
          source: staged?.source ?? 'unknown',
          ...(staged?.operation ? { operation: staged.operation } : {}),
          createdAt,
          updatedAt: str(approval.updatedAt) || createdAt,
          documents: staged ? await stagedDocuments(api, staged) : [],
          traceSpans: [],
        };
      }
      summary.pendingApproval = info;
      summary.traceSpans.unshift(span);
      if (summary.createdAt === '' || (createdAt && createdAt < summary.createdAt)) summary.createdAt = createdAt;
    }
    if (summary) summaries.push(summary);
  }

  summaries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  if (focus) {
    const index = summaries.findIndex((s) => s.aiBatchId === focus);
    if (index > 0) summaries.unshift(...summaries.splice(index, 1));
  }
  return summaries;
}
