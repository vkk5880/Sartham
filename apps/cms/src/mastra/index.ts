import { lookup as dnsLookupNode } from 'node:dns/promises';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { Payload } from 'payload';
import { Mastra } from '@mastra/core/mastra';
import type { AnyWorkflow } from '@mastra/core/workflows';
import type { SupportedDbDriver } from '@/db';
import { purgeGateway, type PurgeGatewayResult } from '@/hooks/purgeGateway';
import {
  AISsrfError,
  getActiveAIConfig,
  type ActiveAIConfig,
  type DnsLookupFn,
} from '@/lib/ai/providers';
import {
  DEFAULT_JOB_LEASE_DURATION_MS,
  JobLeaseConflictError,
  checkpointJob,
  claimNextJob,
  completeJob,
  executeLeasedJobStep,
  failJob,
  renewLease,
  type JobLeaseDb,
  type LeasedJobRecord,
} from '@/lib/jobs/lease';
import { isQuiescing as isNodeQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';

/** Batches larger than this are staged in `pending-approvals` instead of being applied. */
export const MASTRA_APPROVAL_THRESHOLD = 5;

/**
 * Workflow id registry. This module never statically imports a workflow file (the workflow files import
 * helpers from here). Runners are loaded with literal lazy `import()` expressions below.
 */
export const MASTRA_WORKFLOW_IDS = {
  wpLexicalCleaner: 'wpLexicalCleaner',
  seoNewsroom: 'seoNewsroom',
  aiLiveDesigner: 'aiLiveDesigner',
} as const;

export type MastraWorkflowId = (typeof MASTRA_WORKFLOW_IDS)[keyof typeof MASTRA_WORKFLOW_IDS];

type MastraTargetCollection = 'pages' | 'posts' | 'custom_entries';
const TARGET_COLLECTIONS: readonly string[] = ['pages', 'posts', 'custom_entries'];

// ---------------------------------------------------------------------------------------------
// SSRF-guarded fetch
// ---------------------------------------------------------------------------------------------

export interface SsrfGuardedFetchOptions {
  /** Injectable resolver. Defaults to `node:dns/promises` `lookup(host, { all: true })`. */
  dnsLookup?: DnsLookupFn;
  /** Egress proxy base URL. Falls back to `process.env.GO_GATEWAY_EGRESS_PROXY_URL`. */
  egressProxyUrl?: string;
  /** Transport. Defaults to the global `fetch` resolved at call time. */
  fetchImpl?: typeof fetch;
  /** Maximum redirect hops, each re-validated. Default 3. */
  maxRedirects?: number;
  /** Permits loopback targets only (local Ollama in non-production). Every other private range stays blocked. */
  allowLoopback?: boolean;
}

export const EGRESS_TARGET_HEADER = 'x-sartham-egress-target';
const DEFAULT_MAX_REDIRECTS = 3;
const BLOCKED_HOSTNAMES = new Set(['metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal']);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

function parseIPv4(value: string): number[] | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isBlockedIPv4(o: readonly number[], allowLoopback: boolean): boolean {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 127) return !allowLoopback;
  if (a === 0 || a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return a >= 224;
}

function parseIPv6(raw: string): number[] | null {
  let text = raw.split('%')[0]!.toLowerCase();
  if (text.includes('.')) {
    const idx = text.lastIndexOf(':');
    const v4 = parseIPv4(text.slice(idx + 1));
    if (!v4) return null;
    text = `${text.slice(0, idx + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...(halves.length === 2 ? new Array<string>(missing).fill('0') : []), ...right];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function isBlockedIPv6(g: readonly number[], allowLoopback: boolean): boolean {
  const g0 = g[0]!;
  const embedded = (hi: number, lo: number): number[] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  const zeros = (from: number, to: number): boolean => g.slice(from, to).every((x) => x === 0);
  if (zeros(0, 5) && (g[5] === 0 || g[5] === 0xffff)) {
    // ::, ::1, ::a.b.c.d (compatible) and ::ffff:a.b.c.d (mapped)
    if (g[5] === 0 && g[6] === 0 && g[7] === 0) return true;
    if (g[5] === 0 && g[6] === 0 && g[7] === 1) return !allowLoopback;
    return isBlockedIPv4(embedded(g[6]!, g[7]!), allowLoopback);
  }
  if (g0 === 0x64 && g[1] === 0xff9b && zeros(2, 6)) return isBlockedIPv4(embedded(g[6]!, g[7]!), allowLoopback); // NAT64
  if (g0 === 0x2002) return isBlockedIPv4(embedded(g[1]!, g[2]!), allowLoopback); // 6to4
  if (g0 === 0x2001 && g[1] === 0) return true; // Teredo
  if ((g0 & 0xffc0) === 0xfe80) return true; // link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // site-local
  if ((g0 & 0xfe00) === 0xfc00) return true; // unique local
  return (g0 & 0xff00) === 0xff00; // multicast
}

/** True when the literal IP (v4, v6, v4-mapped v6) is loopback, private, link-local, metadata or otherwise non-public. */
export function isBlockedIpAddress(address: string, allowLoopback = false): boolean {
  const kind = isIP(address);
  if (kind === 4) return isBlockedIPv4(parseIPv4(address) ?? [0, 0, 0, 0], allowLoopback);
  if (kind === 6) {
    const groups = parseIPv6(address);
    return groups === null ? true : isBlockedIPv6(groups, allowLoopback);
  }
  return true;
}

function isBlockedHostname(host: string, allowLoopback: boolean): boolean {
  if (host === 'localhost') return !allowLoopback;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost')) return !allowLoopback;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function normalizeResolved(result: unknown): string[] {
  const items = Array.isArray(result) ? result : [result];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object' && typeof (item as { address?: unknown }).address === 'string') {
      out.push((item as { address: string }).address);
    }
  }
  return out;
}

async function resolveAddresses(host: string, dnsLookup: DnsLookupFn | undefined): Promise<string[]> {
  try {
    const raw = dnsLookup
      ? await (dnsLookup as unknown as (hostname: string) => Promise<unknown>)(host)
      : await dnsLookupNode(host, { all: true, verbatim: true });
    return normalizeResolved(raw);
  } catch {
    throw new AISsrfError(`Blocked outbound request: host "${host}" could not be resolved.`);
  }
}

/** Throws `AISsrfError` unless the URL is http(s), carries no credentials and resolves only to public addresses. */
async function assertPublicTarget(url: URL, options: SsrfGuardedFetchOptions): Promise<void> {
  const allowLoopback = options.allowLoopback === true;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AISsrfError(`Blocked outbound request: protocol "${url.protocol}" is not allowed.`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new AISsrfError('Blocked outbound request: credentials in the URL are not allowed.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === '') throw new AISsrfError('Blocked outbound request: empty host.');
  if (isIP(host) !== 0) {
    if (isBlockedIpAddress(host, allowLoopback)) throw new AISsrfError(`Blocked outbound request to a private address (${host}).`);
    return;
  }
  if (isBlockedHostname(host, allowLoopback)) throw new AISsrfError(`Blocked outbound request to host "${host}".`);
  const addresses = await resolveAddresses(host, options.dnsLookup);
  if (addresses.length === 0) throw new AISsrfError(`Blocked outbound request: host "${host}" has no addresses.`);
  // Rebinding guard: a single private answer rejects the whole host.
  for (const address of addresses) {
    if (isBlockedIpAddress(address, allowLoopback)) {
      throw new AISsrfError(`Blocked outbound request: host "${host}" resolves to a private address.`);
    }
  }
}

/**
 * `fetch` that validates every hop (initial URL and each redirect) before any bytes leave the process.
 * With an egress proxy configured the validated request is forwarded to it, with the original URL in
 * `x-sartham-egress-target`. Without a proxy, the resolved addresses are validated but not pinned for the
 * connection, so deployments that need rebinding immunity at connect time must set the egress proxy.
 */
export function createSsrfGuardedFetch(options: SsrfGuardedFetchOptions = {}): typeof fetch {
  const guarded = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const transport = options.fetchImpl ?? globalThis.fetch;
    const proxyRaw = (options.egressProxyUrl ?? process.env.GO_GATEWAY_EGRESS_PROXY_URL ?? '').trim();
    let proxy: URL | null = null;
    if (proxyRaw !== '') {
      try {
        proxy = new URL(proxyRaw);
      } catch {
        throw new AISsrfError('Blocked outbound request: the egress proxy URL is invalid.');
      }
      if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') {
        throw new AISsrfError('Blocked outbound request: the egress proxy URL is invalid.');
      }
    }

    const fromRequest = typeof Request !== 'undefined' && input instanceof Request ? input : null;
    let current: URL;
    try {
      current = new URL(fromRequest ? fromRequest.url : input instanceof URL ? input.href : String(input));
    } catch {
      throw new AISsrfError('Blocked outbound request: invalid URL.');
    }
    let method = (init?.method ?? fromRequest?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers ?? fromRequest?.headers);
    let body: BodyInit | null | undefined = init?.body;
    if (body === undefined && fromRequest && method !== 'GET' && method !== 'HEAD') {
      body = await fromRequest.clone().arrayBuffer();
    }
    const signal = init?.signal ?? fromRequest?.signal ?? undefined;
    const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

    for (let hop = 0; ; hop += 1) {
      await assertPublicTarget(current, options);
      const sendHeaders = new Headers(headers);
      let target = current;
      if (proxy) {
        sendHeaders.set(EGRESS_TARGET_HEADER, current.href);
        target = proxy;
      }
      const response = await transport(target.href, {
        ...init,
        method,
        headers: sendHeaders,
        body: body ?? null,
        signal,
        redirect: 'manual',
      });
      const location = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || response.status === 304 || !location) return response;
      if (hop >= maxRedirects) throw new AISsrfError('Blocked outbound request: too many redirects.');
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new AISsrfError('Blocked outbound request: invalid redirect location.');
      }
      if (response.status === 307 || response.status === 308) {
        if (body !== undefined && body !== null) {
          throw new AISsrfError('Blocked outbound request: redirect with a request body is not followed.');
        }
      } else if (method !== 'GET' && method !== 'HEAD') {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
        headers.delete('content-length');
      }
      if (next.origin !== current.origin) headers.delete('authorization');
      current = next;
    }
  };
  return guarded as typeof fetch;
}

// ---------------------------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------------------------

export function createBatchUuid(): string {
  return randomUUID();
}

export function resolveMastraDbDriver(explicitDriver?: SupportedDbDriver): SupportedDbDriver {
  if (explicitDriver === 'sqlite' || explicitDriver === 'postgres') return explicitDriver;
  return process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite';
}

/** The explicit handle, else the Payload database adapter (it exposes `client` or `pool`). */
export function resolveMastraLeaseDb(payload: Payload, explicitDb?: JobLeaseDb): JobLeaseDb | null {
  if (explicitDb) return explicitDb;
  const db = (payload as unknown as { db?: unknown } | undefined)?.db;
  return db && typeof db === 'object' ? (db as JobLeaseDb) : null;
}

/** Numeric ids stay numeric on `defaultIDType: 'number'` adapters; otherwise ids are strings. */
export function normalizeMastraDocId(payload: Payload, docId: string | number): string | number {
  const idType = (payload as unknown as { db?: { defaultIDType?: string } } | undefined)?.db?.defaultIDType;
  if (idType === 'number') {
    const n = typeof docId === 'number' ? docId : Number(docId);
    if (String(docId).trim() !== '' && Number.isFinite(n)) return n;
  }
  return typeof docId === 'number' ? (idType === 'text' ? String(docId) : docId) : String(docId);
}

export function dispatchMastraPurge(params: {
  paths: string[];
  reason: string;
  actorId?: string;
  fetchImpl?: typeof fetch;
}): Promise<PurgeGatewayResult> {
  return purgeGateway({ mode: 'url', paths: params.paths, reason: params.reason, actorId: params.actorId, fetchImpl: params.fetchImpl });
}

// ---------------------------------------------------------------------------------------------
// Fenced checkpoint / quiesce release
// ---------------------------------------------------------------------------------------------

export interface MastraLeaseParams {
  payload: Payload;
  db: JobLeaseDb | null;
  driver: SupportedDbDriver;
  jobId?: string | number;
  workerId?: string;
  leaseToken?: string;
  checkpointJson: unknown;
}

function hasLease(p: MastraLeaseParams): p is MastraLeaseParams & { db: JobLeaseDb; jobId: string | number; workerId: string; leaseToken: string } {
  return p.db !== null && p.jobId !== undefined && !!p.workerId && !!p.leaseToken;
}

/** Persists `checkpointJson` fenced by `leaseToken`. A stale token throws `JobLeaseConflictError` and writes nothing. No-op without a lease. */
export async function checkpointMastraStep(params: MastraLeaseParams): Promise<void> {
  if (!hasLease(params)) return;
  await checkpointJob({
    db: params.db,
    driver: params.driver,
    jobId: params.jobId,
    workerId: params.workerId,
    leaseToken: params.leaseToken,
    checkpointJson: params.checkpointJson,
  });
}

type SqlRunner = (sql: string, values: unknown[]) => Promise<ReadonlyArray<Record<string, unknown>>>;

const isFn = (value: unknown, name: string): boolean =>
  typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>)[name] === 'function';

function sqlRunner(db: JobLeaseDb, driver: SupportedDbDriver): SqlRunner {
  if (driver === 'sqlite') {
    const target = [db.client, db.$client, db].find((c) => isFn(c, 'execute')) as
      | { execute(s: { sql: string; args: unknown[] }): Promise<{ rows: ReadonlyArray<unknown> }> }
      | undefined;
    if (!target) throw new Error('[MASTRA ERROR] No SQLite client found on the database adapter.');
    return async (sql, values) => (await target.execute({ sql, args: values })).rows as ReadonlyArray<Record<string, unknown>>;
  }
  const target = [db.pool, db.$client, db].find((c) => isFn(c, 'query')) as
    | { query(text: string, values: unknown[]): Promise<{ rows: ReadonlyArray<unknown> }> }
    | undefined;
  if (!target) throw new Error('[MASTRA ERROR] No PostgreSQL client found on the database adapter.');
  return async (sql, values) => (await target.query(sql, values)).rows as ReadonlyArray<Record<string, unknown>>;
}

const asString = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const asIso = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : v instanceof Date ? v.toISOString() : String(v));
const asJson = (v: unknown): unknown => {
  if (typeof v !== 'string') return v ?? null;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

function mapJobRow(row: Record<string, unknown>): LeasedJobRecord {
  return {
    id: row.id as string | number,
    type: row.type as LeasedJobRecord['type'],
    status: row.status as LeasedJobRecord['status'],
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    idempotencyKey: asString(row.idempotency_key),
    nextRunAt: asIso(row.next_run_at),
    leaseToken: asString(row.lease_token),
    heartbeatAt: asIso(row.heartbeat_at),
    cancelledAt: asIso(row.cancelled_at),
    workerId: asString(row.worker_id),
    leaseUntil: asIso(row.lease_until),
    checkpointJson: asJson(row.checkpoint_json),
    aiBatchId: asString(row.ai_batch_id),
    payload: asJson(row.payload),
    error: asString(row.error),
    createdAt: asIso(row.created_at),
    updatedAt: asIso(row.updated_at),
  };
}

/**
 * Saves `checkpointJson` and hands the job back to the queue in one fenced statement (`status = 'queued'`, lease
 * cleared, the attempt this pause consumed refunded). A stale lease token throws `JobLeaseConflictError`.
 * Returns `null` when there is no lease to release.
 */
export async function releaseMastraLeaseForQuiesce(params: MastraLeaseParams): Promise<LeasedJobRecord | null> {
  if (!hasLease(params)) return null;
  const run = sqlRunner(params.db, params.driver);
  const pg = params.driver === 'postgres';
  const values: unknown[] = [];
  const add = (value: unknown, cast?: 'timestamptz' | 'jsonb'): string => {
    values.push(value);
    return pg ? `$${values.length}${cast ? `::${cast}` : ''}` : '?';
  };
  const now = new Date().toISOString();
  const checkpoint =
    params.checkpointJson === undefined ? '' : `checkpoint_json = ${params.checkpointJson === null ? 'NULL' : add(JSON.stringify(params.checkpointJson), 'jsonb')}, `;
  const set =
    `status = 'queued', worker_id = NULL, lease_token = NULL, lease_until = NULL, ${checkpoint}` +
    `attempts = CASE WHEN COALESCE(attempts, 0) > 0 THEN COALESCE(attempts, 0) - 1 ELSE 0 END, ` +
    `heartbeat_at = ${add(now, 'timestamptz')}, updated_at = ${add(now, 'timestamptz')}`;
  const where = `id = ${add(params.jobId)} AND worker_id = ${add(params.workerId)} AND lease_token = ${add(params.leaseToken)} AND status = 'processing'`;
  const rows = await trackActiveWriter(() => run(`UPDATE jobs SET ${set} WHERE ${where} RETURNING *`, values), { allowDuringQuiesce: true });
  if (rows.length === 0) throw new JobLeaseConflictError();
  return mapJobRow(rows[0] as Record<string, unknown>);
}

// ---------------------------------------------------------------------------------------------
// Audit and staged-approval writers
// ---------------------------------------------------------------------------------------------

export interface WriteMastraAuditLogParams {
  payload: Payload;
  driver: SupportedDbDriver;
  entityCollection: MastraTargetCollection;
  documentId: string | number;
  aiBatchId: string;
  /** `{ source, operation, before, after, changedFields, status? }`. `kind: 'ai_mutation'` is added when absent. */
  diffJson: Record<string, unknown>;
  actorId?: string | number;
  action?: 'create' | 'update';
}

function assertTargetCollection(value: unknown): MastraTargetCollection {
  if (typeof value !== 'string' || !TARGET_COLLECTIONS.includes(value)) {
    throw new Error(`[MASTRA ERROR] Unsupported target collection "${String(value)}".`);
  }
  return value as MastraTargetCollection;
}

/** Appends one `audit-logs` row in the shared AI-mutation shape and returns its id. */
export async function writeMastraAuditLog(params: WriteMastraAuditLogParams): Promise<string> {
  const entityCollection = assertTargetCollection(params.entityCollection);
  const action = params.action ?? 'update';
  const diffJson = { ...params.diffJson, kind: params.diffJson.kind ?? 'ai_mutation' };
  const created = await trackActiveWriter(() =>
    params.payload.create({
      collection: 'audit-logs' as never,
      data: {
        action,
        entityCollection,
        documentId: String(params.documentId),
        aiBatchId: params.aiBatchId,
        diffJson,
      } as never,
      overrideAccess: true,
      context: { systemActorId: params.actorId !== undefined ? String(params.actorId) : 'mastra', auditAction: action },
    }),
  );
  return String((created as { id: string | number }).id);
}

export interface StageMastraBulkApprovalParams {
  payload: Payload;
  driver: SupportedDbDriver;
  title: string;
  targetCollection: MastraTargetCollection;
  targetIds: Array<string | number>;
  aiBatchId: string;
  /** Supplies `items`, and optionally `operation` and `source`. */
  proposedChanges: Record<string, unknown>;
}

/**
 * Creates ONE `pending-approvals` row (`status: 'pending_review'`) holding the whole batch. Nothing is written to
 * the target collections: the change lands only when a reviewer approves it.
 */
export async function stageMastraBulkApproval(params: StageMastraBulkApprovalParams): Promise<string> {
  const targetCollection = assertTargetCollection(params.targetCollection);
  const items = params.proposedChanges.items;
  if (!Array.isArray(items)) throw new Error('[MASTRA ERROR] proposedChanges.items must be an array.');
  const proposedChanges = {
    ...params.proposedChanges,
    kind: 'ai_batch',
    source: typeof params.proposedChanges.source === 'string' ? params.proposedChanges.source : 'mastra',
    operation: typeof params.proposedChanges.operation === 'string' ? params.proposedChanges.operation : 'update',
    targetIds: params.targetIds,
    items,
  };
  const created = await trackActiveWriter(() =>
    params.payload.create({
      collection: 'pending-approvals' as never,
      data: {
        title: params.title,
        status: 'pending_review',
        targetCollection,
        targetDocId: '',
        aiBatchId: params.aiBatchId,
        proposedChanges,
      } as never,
      overrideAccess: true,
    }),
  );
  return String((created as { id: string | number }).id);
}

// ---------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------

export interface CreateMastraRuntimeOptions {
  /** Skips `getActiveAIConfig(payload)`. */
  aiConfig?: ActiveAIConfig;
  ssrfFetch?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  egressProxyUrl?: string;
}

export interface MastraRuntime {
  mastra: Mastra;
  aiConfig: ActiveAIConfig;
  ssrfFetch: typeof fetch;
  getWorkflow: (id: MastraWorkflowId) => AnyWorkflow;
}

type WorkflowRunner = (input: Record<string, unknown>) => Promise<unknown>;

/** Literal specifiers only. These modules import this one, so they are never loaded statically. */
async function loadWorkflowRunner(id: MastraWorkflowId): Promise<WorkflowRunner> {
  switch (id) {
    case 'wpLexicalCleaner': {
      const loaded = await import('@/mastra/workflows/wpLexicalCleaner');
      return loaded.runWpLexicalCleanerWorkflow as unknown as WorkflowRunner;
    }
    case 'seoNewsroom': {
      const loaded = await import('@/mastra/workflows/seoNewsroom');
      return loaded.runSeoNewsroomWorkflow as unknown as WorkflowRunner;
    }
    case 'aiLiveDesigner': {
      const loaded = await import('@/mastra/workflows/aiLiveDesigner');
      return loaded.runAiLiveDesignerWorkflow as unknown as WorkflowRunner;
    }
    default:
      throw new Error(`[MASTRA ERROR] Unknown workflow id "${String(id)}".`);
  }
}

/** Builds a Mastra instance (Apache-2.0 core only) bound to the active BYOK configuration. */
export async function createMastraRuntime(payload: Payload, options: CreateMastraRuntimeOptions = {}): Promise<MastraRuntime> {
  const aiConfig = options.aiConfig ?? (await getActiveAIConfig(payload));
  const ssrfFetch = options.ssrfFetch ?? createSsrfGuardedFetch({ dnsLookup: options.dnsLookup, egressProxyUrl: options.egressProxyUrl });
  const [cleaner, newsroom, designer] = await Promise.all([
    import('@/mastra/workflows/wpLexicalCleaner'),
    import('@/mastra/workflows/seoNewsroom'),
    import('@/mastra/workflows/aiLiveDesigner'),
  ]);
  const workflows = {
    wpLexicalCleaner: cleaner.wpLexicalCleanerWorkflow,
    seoNewsroom: newsroom.seoNewsroomWorkflow,
    aiLiveDesigner: designer.aiLiveDesignerWorkflow,
  } as unknown as Record<MastraWorkflowId, AnyWorkflow>;
  const mastra = new Mastra({ logger: false, workflows });
  return {
    mastra,
    aiConfig,
    ssrfFetch,
    getWorkflow: (id) => {
      const workflow = workflows[id];
      if (!workflow) throw new Error(`[MASTRA ERROR] Unknown workflow id "${String(id)}".`);
      return workflow;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Leased execution
// ---------------------------------------------------------------------------------------------

export interface MastraWorkflowExecutionOptions {
  payload: Payload;
  /** With `leaseToken`, the caller already holds this job's lease (it is renewed, not re-claimed). */
  jobId?: string | number;
  /** Giving a `workerId` runs the workflow under a `Jobs` lease. */
  workerId?: string;
  leaseToken?: string;
  leaseDurationMs?: number;
  workflowId: MastraWorkflowId;
  input: Record<string, unknown>;
  db?: JobLeaseDb;
  driver?: SupportedDbDriver;
  isQuiescing?: () => boolean;
  ssrfFetch?: typeof fetch;
  purgeFetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  egressProxyUrl?: string;
}

export interface LeasedMastraWorkflowResult {
  claimed: boolean;
  pausedOnQuiesce: boolean;
  job: LeasedJobRecord | null;
  result: unknown;
  /** Set when the workflow threw (the job was failed or re-queued) or the lease was lost mid-run. */
  error?: string;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Runs one workflow under a fenced `Jobs` lease. Two workers racing for the same row get exactly one claim
 * (`claimNextJob` is a single conditional UPDATE). Every checkpoint carries the lease token. When the node
 * is quiescing at a step boundary the checkpoint is saved, the lease released and `pausedOnQuiesce` returned.
 */
export async function runLeasedMastraWorkflow(options: MastraWorkflowExecutionOptions): Promise<LeasedMastraWorkflowResult> {
  const driver = resolveMastraDbDriver(options.driver);
  const quiescing = options.isQuiescing ?? isNodeQuiescing;
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_JOB_LEASE_DURATION_MS;
  const leased = options.workerId !== undefined || options.leaseToken !== undefined;
  const lost: LeasedMastraWorkflowResult = { claimed: false, pausedOnQuiesce: false, job: null, result: undefined };

  let db: JobLeaseDb | null = null;
  let job: LeasedJobRecord | null = null;
  if (leased) {
    if (!options.workerId) throw new Error('[MASTRA ERROR] workerId is required to run under a lease.');
    db = resolveMastraLeaseDb(options.payload, options.db);
    if (!db) throw new Error('[MASTRA ERROR] No database handle available for the Jobs lease.');
    if (options.leaseToken !== undefined && options.jobId !== undefined) {
      try {
        job = await renewLease({ db, driver, jobId: options.jobId, workerId: options.workerId, leaseToken: options.leaseToken, leaseDurationMs });
      } catch (error) {
        if (error instanceof JobLeaseConflictError) return lost;
        throw error;
      }
    } else {
      const claim = await claimNextJob({ db, driver, workerId: options.workerId, leaseDurationMs, isQuiescing: quiescing, types: ['ai_batch'] });
      if (!claim) return lost;
      if (options.jobId !== undefined && String(claim.id) !== String(options.jobId)) {
        // The queue handed out a different row than the one this run is for: give it straight back.
        await releaseMastraLeaseForQuiesce({
          payload: options.payload,
          db,
          driver,
          jobId: claim.id,
          workerId: options.workerId,
          leaseToken: claim.leaseToken,
          checkpointJson: undefined,
        }).catch(() => null);
        return lost;
      }
      job = claim;
    }
  }

  const lease = job && db ? { db, jobId: job.id, workerId: job.workerId as string, leaseToken: job.leaseToken as string } : null;
  const release = async (checkpointJson: unknown): Promise<LeasedJobRecord | null> => {
    if (!lease) return null;
    try {
      return await releaseMastraLeaseForQuiesce({ payload: options.payload, driver, ...lease, checkpointJson });
    } catch (error) {
      // The runner may already have released it. Anything else is a real failure.
      if (error instanceof JobLeaseConflictError) return null;
      throw error;
    }
  };

  const resume = options.input.resumeCheckpoint ?? job?.checkpointJson ?? undefined;
  if (lease && quiescing()) {
    const paused = await release(resume);
    return { claimed: true, pausedOnQuiesce: true, job: paused ?? job, result: undefined };
  }

  const run = async (): Promise<unknown> => {
    const runner = await loadWorkflowRunner(options.workflowId);
    const ssrfFetch = options.ssrfFetch ?? createSsrfGuardedFetch({ dnsLookup: options.dnsLookup, egressProxyUrl: options.egressProxyUrl });
    // The workflows call the BYOK model through this config. Without one they use their offline fallback.
    let aiConfig: unknown = options.input.aiConfig;
    if (aiConfig === undefined) {
      try {
        aiConfig = await getActiveAIConfig(options.payload);
      } catch {
        aiConfig = undefined;
      }
    }
    return runner({
      ...options.input,
      ...(aiConfig !== undefined ? { aiConfig } : {}),
      ...(resume !== undefined ? { resumeCheckpoint: resume } : {}),
      payload: options.payload,
      jobId: lease?.jobId ?? options.jobId,
      workerId: lease?.workerId,
      leaseToken: lease?.leaseToken,
      leaseDurationMs,
      db: lease?.db,
      driver,
      isQuiescing: quiescing,
      ssrfFetch,
      purgeFetchImpl: options.purgeFetchImpl,
    });
  };

  if (!lease || !job) {
    // Unleased run: no job row, nothing to fence.
    return { claimed: true, pausedOnQuiesce: false, job: null, result: await run() };
  }

  let outcome: { job: LeasedJobRecord; result?: unknown; error?: Error };
  try {
    outcome = await executeLeasedJobStep({ db: lease.db, driver, job, workerId: lease.workerId, leaseDurationMs, step: run });
  } catch (error) {
    if (error instanceof JobLeaseConflictError) return { ...lost, error: 'lease_lost' };
    throw error;
  }

  if (outcome.error) {
    if (outcome.error instanceof JobLeaseConflictError) return { ...lost, error: 'lease_lost' };
    const message = errorMessage(outcome.error);
    try {
      const failed = await failJob({ ...lease, driver, error: message });
      return { claimed: true, pausedOnQuiesce: false, job: failed, result: undefined, error: message };
    } catch (error) {
      if (error instanceof JobLeaseConflictError) return { ...lost, error: 'lease_lost' };
      throw error;
    }
  }

  const result = outcome.result as { pausedOnQuiesce?: unknown; checkpointJson?: unknown } | undefined;
  const checkpointJson = result?.checkpointJson;
  try {
    if (result?.pausedOnQuiesce === true) {
      const paused = await release(checkpointJson);
      return { claimed: true, pausedOnQuiesce: true, job: paused ?? outcome.job, result: outcome.result };
    }
    const completed = await completeJob({ ...lease, driver, ...(checkpointJson !== undefined ? { checkpointJson } : {}) });
    return { claimed: true, pausedOnQuiesce: false, job: completed, result: outcome.result };
  } catch (error) {
    if (error instanceof JobLeaseConflictError) return { ...lost, error: 'lease_lost' };
    throw error;
  }
}
