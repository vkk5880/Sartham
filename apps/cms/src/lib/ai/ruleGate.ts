import { randomUUID } from 'node:crypto';
import type { Payload } from 'payload';
import type { AuthUser } from '@/lib/auth/access';
import { purgeGateway } from '@/hooks/purgeGateway';
import { assertDocumentNotLocked, DocumentLockedError } from '@/lib/ai/documentLocks';
import { isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const MCP_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const MCP_MAX_BATCH_SIZE = 25;
/** Batches larger than this are staged in `pending-approvals` instead of executing. */
export const MCP_APPROVAL_THRESHOLD = 5;

export const ALLOWED_MCP_MUTATION_COLLECTIONS = ['pages', 'posts', 'custom_entries'] as const;
export const PROTECTED_MCP_COLLECTIONS = [
  'users',
  'audit-logs',
  'pending-approvals',
  'ai-settings',
  'plugin_records',
  'jobs',
  '_custom_schemas',
  'payload-locked-documents',
  'payload-preferences',
  'payload-migrations',
  'payload-mcp-api-keys',
  'payload-jobs',
] as const;

export type McpToolAction = 'create' | 'update' | 'delete' | 'find' | 'unknown';
type McpWriteAction = 'create' | 'update';
type RejectStatus = 400 | 401 | 403 | 404 | 413 | 423 | 500 | 503;

export interface McpToolRequest {
  payload: Payload;
  user: AuthUser | { id?: string | number; roles?: unknown } | null | undefined;
  rawBodyBytes: number;
  toolAction: McpToolAction;
  collection: string;
  targetIds?: Array<string | number>;
  changes?: Record<string, unknown> | Array<Record<string, unknown>>;
  isDelete?: boolean;
  where?: Record<string, unknown>;
  draft?: boolean;
  locale?: string;
  ipAddress?: string;
  purgeGatewayFn?: typeof purgeGateway;
}

export interface McpGateRejectedDecision {
  status: RejectStatus;
  code: string;
  message: string;
  retryable?: boolean;
}

export interface McpGateInterceptedDecision {
  status: 202;
  code: 'PENDING_APPROVAL';
  message: string;
  approvalId: string | number;
  aiBatchId: string;
  collection: string;
  operation: McpWriteAction;
  targetIds: Array<string | number>;
  count: number;
}

export interface McpGateAllowedResult {
  id: string | number;
  doc: Record<string, unknown>;
  auditLogId?: string | number;
}

export interface McpGateAllowedDecision {
  status: 200;
  code: 'OK';
  message: string;
  collection: string;
  operation: McpWriteAction | 'find';
  /** UUID stamped on every written document. Absent for reads. */
  aiBatchId?: string;
  results: McpGateAllowedResult[];
  /** Raw paginated result of a read. */
  found?: Record<string, unknown>;
  purged: boolean;
}

export type McpGateDecision = McpGateRejectedDecision | McpGateInterceptedDecision | McpGateAllowedDecision;

type Loose = Record<string, unknown>;
type LocalApi = Record<'find' | 'findByID' | 'create' | 'update', (args: Loose) => Promise<any>>;
const api = (payload: Payload): LocalApi => payload as unknown as LocalApi;
const isRecord = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v);

const reject = (status: RejectStatus, code: string, message: string, retryable?: boolean): McpGateRejectedDecision =>
  retryable === undefined ? { status, code, message } : { status, code, message, retryable };

export function normalizeMcpCollectionSlug(rawCollection: string): string {
  const slug = String(rawCollection ?? '').trim().toLowerCase();
  return slug === '_custom_entries' ? 'custom_entries' : slug;
}

export function normalizeMcpToolAction(toolAction: string, isDelete?: boolean): McpToolAction {
  if (isDelete === true) return 'delete';
  const name = String(toolAction ?? '').trim().toLowerCase();
  for (const action of ['create', 'update', 'delete', 'find'] as const) {
    if (name === action || name.startsWith(action)) return action;
  }
  return 'unknown';
}

const isProtected = (slug: string): boolean =>
  (PROTECTED_MCP_COLLECTIONS as readonly string[]).includes(slug) || slug.startsWith('payload-') || slug.startsWith('_');
const isAllowed = (slug: string): boolean => (ALLOWED_MCP_MUTATION_COLLECTIONS as readonly string[]).includes(slug);

const errorStatus = (err: unknown): number | undefined =>
  isRecord(err) && typeof err.status === 'number' ? err.status : isRecord(err) && typeof err.statusCode === 'number' ? err.statusCode : undefined;

/** Maps a thrown Payload, lock or quiesce error to a gate decision. Unknown errors become a generic 500. */
function mapError(err: unknown): McpGateRejectedDecision {
  if (err instanceof DocumentLockedError) return reject(423, 'DOCUMENT_LOCKED', err.message);
  const status = errorStatus(err);
  const message = err instanceof Error ? err.message : 'Request failed.';
  const code = isRecord(err) && typeof err.code === 'string' ? err.code : undefined;
  if (status === 503) return reject(503, code ?? 'NODE_QUIESCING', message, true);
  if (status === 423) return reject(423, 'DOCUMENT_LOCKED', message);
  if (status === 403) return reject(403, 'FORBIDDEN', message);
  if (status === 404) return reject(404, 'NOT_FOUND', message);
  if (status === 400) return reject(400, 'INVALID_REQUEST', message);
  return reject(500, 'INTERNAL_ERROR', 'The request could not be completed.');
}

/** Checks the collection's own access function. A function result of `true` or a `Where` both mean "not denied here". */
async function accessAllowed(payload: Payload, slug: string, op: 'create' | 'update' | 'delete' | 'read', user: unknown): Promise<boolean> {
  const config = (payload as unknown as { collections?: Record<string, { config?: { access?: Loose } }> }).collections?.[slug]
    ?.config;
  const fn = config?.access?.[op];
  if (typeof fn !== 'function') return Boolean(user);
  const req = { user, payload, context: {}, headers: new Headers() };
  const result = await (fn as (a: { req: unknown }) => unknown)({ req });
  return result !== false && result !== undefined && result !== null;
}

interface WorkItem {
  id?: string | number;
  data: Loose;
}

function buildItems(action: McpWriteAction, targetIds: Array<string | number>, changes: McpToolRequest['changes']): WorkItem[] | null {
  if (action === 'create') {
    const list = Array.isArray(changes) ? changes : changes ? [changes] : [];
    return list.every(isRecord) ? list.map((data) => ({ data: { ...data } })) : null;
  }
  if (Array.isArray(changes)) {
    if (changes.length !== targetIds.length || !changes.every(isRecord)) return null;
    return targetIds.map((id, i) => ({ id, data: { ...(changes[i] as Loose) } }));
  }
  if (!isRecord(changes)) return null;
  return targetIds.map((id) => ({ id, data: { ...changes } }));
}

const pick = (source: Loose | undefined, keys: string[]): Loose => {
  const out: Loose = {};
  for (const key of keys) out[key] = source && key in source ? source[key] : null;
  return out;
};

export async function evaluateMcpRuleGate(req: McpToolRequest): Promise<McpGateDecision> {
  const { payload, user } = req;
  const slug = normalizeMcpCollectionSlug(req.collection);
  const action = normalizeMcpToolAction(req.toolAction, req.isDelete);
  const isWrite = action === 'create' || action === 'update' || action === 'delete';

  // Stage 1: payload cap, authentication, quiesce.
  if (!Number.isFinite(req.rawBodyBytes) || req.rawBodyBytes > MCP_MAX_PAYLOAD_BYTES) {
    return reject(413, 'PAYLOAD_TOO_LARGE', 'The request body exceeds the 4 MiB limit.');
  }
  if (!user) return reject(401, 'UNAUTHORIZED', 'Authentication is required.');
  if (action === 'unknown') return reject(400, 'INVALID_REQUEST', 'Unknown tool action.');
  if (isWrite && isQuiescing()) return reject(503, 'NODE_QUIESCING', 'This node is draining and no longer accepts writes.', true);

  // Stage 2: RBAC with the caller's identity, then document locks. Skipped for collections stage 4 rejects anyway.
  const allowedCollection = isAllowed(slug) && !isProtected(slug);
  let targetIds = [...(req.targetIds ?? [])];
  const before = new Map<string, Loose>();
  try {
    if (allowedCollection) {
      const op = action === 'find' ? 'read' : action;
      if (!(await accessAllowed(payload, slug, op, user))) return reject(403, 'FORBIDDEN', 'You do not have permission for this operation.');
      if (action === 'update') {
        if (targetIds.length === 0 && req.where) {
          const found = await api(payload).find({
            collection: slug,
            where: req.where,
            depth: 0,
            limit: MCP_MAX_BATCH_SIZE + 1,
            pagination: false,
            user,
            overrideAccess: false,
          });
          targetIds = (found.docs as Loose[]).map((d) => d.id as string | number);
        }
        for (const id of targetIds) {
          const doc = await api(payload).findByID({ collection: slug, id, depth: 0, user, overrideAccess: false });
          before.set(String(id), doc as Loose);
        }
        for (const id of targetIds) await assertDocumentNotLocked({ payload, collection: slug, docId: id, actorId: (user as AuthUser).id });
      }
    }
  } catch (err) {
    return mapError(err);
  }

  // Stage 3: deletes are never allowed through MCP.
  if (action === 'delete') return reject(403, 'DELETE_FORBIDDEN', 'MCP clients cannot delete documents.');

  // Stage 4: collection allow-list and batch size.
  if (isProtected(slug)) return reject(403, 'PROTECTED_COLLECTION', `The "${slug}" collection is protected from MCP access.`);
  if (!isAllowed(slug)) return reject(403, 'COLLECTION_NOT_ALLOWED', `The "${slug}" collection is not available to MCP.`);

  if (action === 'find') {
    try {
      const found = await api(payload).find({
        collection: slug,
        ...(req.targetIds?.length ? { where: { id: { in: req.targetIds } } } : req.where ? { where: req.where } : {}),
        ...(req.draft !== undefined ? { draft: req.draft } : {}),
        ...(req.locale ? { locale: req.locale } : {}),
        user,
        overrideAccess: false,
      });
      return { status: 200, code: 'OK', message: 'OK', collection: slug, operation: 'find', results: [], found, purged: false };
    } catch (err) {
      return mapError(err);
    }
  }

  const operation: McpWriteAction = action;
  const items = buildItems(operation, targetIds, req.changes);
  if (items === null || items.length === 0) return reject(400, 'INVALID_REQUEST', 'The request has no valid changes to apply.');
  const size = Math.max(items.length, targetIds.length);
  if (size > MCP_MAX_BATCH_SIZE) {
    return reject(400, 'BATCH_LIMIT_EXCEEDED', `A batch may contain at most ${MCP_MAX_BATCH_SIZE} documents.`);
  }

  const aiBatchId = randomUUID();

  // Stage 5: 6..25 documents are staged for human review. Nothing is written to the target collection.
  if (size > MCP_APPROVAL_THRESHOLD) {
    try {
      const row = await trackActiveWriter(() =>
        api(payload).create({
          collection: 'pending-approvals',
          data: {
            title: `MCP ${operation}: ${size} ${slug}`,
            status: 'pending_review',
            targetCollection: slug,
            aiBatchId,
            proposedChanges: { kind: 'ai_batch', source: 'mcp', operation, targetIds, items },
          },
        }),
      );
      return {
        status: 202,
        code: 'PENDING_APPROVAL',
        message: `Batch of ${size} documents is pending review.`,
        approvalId: row.id,
        aiBatchId,
        collection: slug,
        operation,
        targetIds,
        count: size,
      };
    } catch (err) {
      return mapError(err);
    }
  }

  // Stage 6: execute 1..5 documents as the caller.
  const results: McpGateAllowedResult[] = [];
  let published = false;
  try {
    await trackActiveWriter(async () => {
      for (const item of items) {
        const data = { ...item.data, aiBatchId };
        const changedFields = Object.keys(item.data).filter((k) => k !== 'aiBatchId');
        const common = {
          collection: slug,
          data,
          user,
          overrideAccess: false,
          overrideLock: false,
          ...(req.draft !== undefined ? { draft: req.draft } : {}),
          ...(req.locale ? { locale: req.locale } : {}),
        };
        const doc: Loose =
          operation === 'create'
            ? await api(payload).create(common)
            : await api(payload).update({ ...common, id: item.id });
        const status = doc._status === 'draft' || req.draft === true ? 'draft' : 'published';
        if (status === 'published') published = true;
        const beforeDoc = operation === 'update' ? before.get(String(item.id)) : undefined;
        const audit = await api(payload).create({
          collection: 'audit-logs',
          context: { systemActorId: String((user as AuthUser).id ?? 'mcp') },
          data: {
            action: operation,
            entityCollection: slug,
            documentId: String(doc.id),
            aiBatchId,
            ...(req.ipAddress ? { ipAddress: req.ipAddress } : {}),
            diffJson: {
              kind: 'ai_mutation',
              source: 'mcp',
              operation,
              before: operation === 'create' ? null : pick(beforeDoc, changedFields),
              after: pick(doc, changedFields),
              changedFields,
              status,
            },
          },
        });
        results.push({ id: doc.id as string | number, doc, auditLogId: audit?.id });
      }
    });
  } catch (err) {
    return mapError(err);
  }

  let purged = false;
  if (published) {
    try {
      const purge = req.purgeGatewayFn ?? purgeGateway;
      const outcome = await purge({ mode: 'version_bump', reason: 'mcp_mutation', actorId: String((user as AuthUser).id ?? '') });
      purged = outcome?.ok === true;
    } catch {
      purged = false;
    }
  }

  return {
    status: 200,
    code: 'OK',
    message: `${results.length} document(s) ${operation === 'create' ? 'created' : 'updated'}.`,
    collection: slug,
    operation,
    aiBatchId,
    results,
    purged,
  };
}
