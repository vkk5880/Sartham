import { createHmac, timingSafeEqual } from 'node:crypto';
import { getPayload, type Payload } from 'payload';
import type { MCPPluginConfig } from '@payloadcms/plugin-mcp';
import config from '@/payload.config';
import { evaluateMcpRuleGate } from '@/lib/ai/ruleGate';

export const dynamic = 'force-dynamic';

/** Same value as `MCP_MAX_PAYLOAD_BYTES` in `@/lib/ai/ruleGate`. Needed before auth and before the gate runs. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MCP_API_KEYS_COLLECTION = 'payload-mcp-api-keys';
const PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = { name: 'sartham-cms-mcp', version: '1.0.0' } as const;

const BASE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Authorization',
} as const;

/**
 * Plugin options describing the collection tools this gateway advertises. Delete is disabled everywhere.
 * `createMcpPlugin()` in `@/lib/ai/mcpPlugin` registers the same surface, which creates `payload-mcp-api-keys`.
 */
export const MCP_GATEWAY_PLUGIN_CONFIG = {
  collections: {
    pages: { description: 'Site pages', enabled: { create: true, delete: false, find: true, update: true } },
    posts: { description: 'Blog posts', enabled: { create: true, delete: false, find: true, update: true } },
    custom_entries: {
      description: 'Custom schema entries',
      enabled: { create: true, delete: false, find: true, update: true },
    },
  },
} as unknown as MCPPluginConfig;

type ToolAction = 'find' | 'create' | 'update';

interface ToolDef {
  name: string;
  action: ToolAction;
  collection: 'pages' | 'posts' | 'custom_entries';
  accessKey: 'pages' | 'posts' | 'customEntries';
  description: string;
  inputSchema: Record<string, unknown>;
}

const idSchema = { oneOf: [{ type: 'string' }, { type: 'number' }] };
const dataSchema = {
  description: 'Field values. An array of objects creates or updates several documents as one batch.',
  oneOf: [
    { type: 'object', additionalProperties: true },
    { type: 'array', items: { type: 'object', additionalProperties: true } },
  ],
};

function buildTool(
  verb: ToolAction,
  collection: ToolDef['collection'],
  accessKey: ToolDef['accessKey'],
  suffix: string,
): ToolDef {
  const common = {
    locale: { type: 'string', description: 'Locale code.' },
  };
  let properties: Record<string, unknown>;
  let required: string[] = [];
  if (verb === 'find') {
    properties = {
      ...common,
      id: { ...idSchema, description: 'Single document id.' },
      where: { type: 'object', additionalProperties: true, description: 'Payload where query.' },
      limit: { type: 'number', minimum: 1 },
      page: { type: 'number', minimum: 1 },
      draft: { type: 'boolean' },
    };
  } else if (verb === 'create') {
    properties = { ...common, data: dataSchema, draft: { type: 'boolean' } };
    required = ['data'];
  } else {
    properties = {
      ...common,
      id: { ...idSchema, description: 'Single document id.' },
      ids: { type: 'array', items: idSchema, description: 'Document ids for a batch update.' },
      where: { type: 'object', additionalProperties: true, description: 'Payload where query.' },
      data: dataSchema,
      draft: { type: 'boolean' },
    };
    required = ['data'];
  }
  return {
    name: `${verb}${suffix}`,
    action: verb,
    collection,
    accessKey,
    description: `${verb[0]?.toUpperCase()}${verb.slice(1)} ${collection.replace('_', ' ')} through the rule gate.`,
    inputSchema: { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false },
  };
}

const TOOLS: readonly ToolDef[] = [
  buildTool('find', 'pages', 'pages', 'Pages'),
  buildTool('create', 'pages', 'pages', 'Pages'),
  buildTool('update', 'pages', 'pages', 'Pages'),
  buildTool('find', 'posts', 'posts', 'Posts'),
  buildTool('create', 'posts', 'posts', 'Posts'),
  buildTool('update', 'posts', 'posts', 'Posts'),
  buildTool('find', 'custom_entries', 'customEntries', 'CustomEntries'),
  buildTool('create', 'custom_entries', 'customEntries', 'CustomEntries'),
  buildTool('update', 'custom_entries', 'customEntries', 'CustomEntries'),
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

type JsonObject = Record<string, unknown>;
type RpcId = string | number | null;

/** The decision shape `evaluateMcpRuleGate` returns (see `McpGateDecision` in `@/lib/ai/ruleGate`). */
interface GateDecisionLike {
  status: number;
  code?: string;
  message?: string;
  aiBatchId?: string;
  approvalId?: string | number;
  collection?: string;
  operation?: string;
  /** Written documents (create/update). */
  results?: Array<{ id?: string | number; doc?: unknown; auditLogId?: string | number }>;
  /** Raw paginated result of a read. */
  found?: unknown;
  purged?: boolean;
  /** Pending-approval batch size. */
  count?: number;
}

interface AuthResult {
  user: unknown;
  /** Set only for MCP API-key auth. */
  accessSettings: JsonObject | null;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rpcCodeFor(status: number): number {
  if (status === 400) return -32602;
  if (status === 405) return -32601;
  return -32000;
}

function rpcError(id: RpcId, status: number, code: string, message: string): { status: number; body: JsonObject } {
  return {
    status,
    body: { jsonrpc: '2.0', id, error: { code: rpcCodeFor(status), message, data: { code, status } } },
  };
}

function wantsEventStream(req: Request): boolean {
  const accept = req.headers.get('accept') ?? '';
  const parts = accept
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const sseIndex = parts.findIndex((part) => part.startsWith('text/event-stream'));
  if (sseIndex === -1) return false;
  const jsonIndex = parts.findIndex((part) => part.startsWith('application/json'));
  return jsonIndex === -1 || sseIndex < jsonIndex;
}

function send(req: Request, status: number, body: JsonObject | null): Response {
  if (body === null) return new Response(null, { status, headers: { ...BASE_HEADERS } });
  if (wantsEventStream(req)) {
    return new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
      status,
      headers: { ...BASE_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' },
    });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function jsonError(status: number, code: string, message: string, id: RpcId = null): Response {
  const { body } = rpcError(id, status, code, message);
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function toCamelCase(value: string): string {
  return value
    .replace(/[-_\s]+(.)?/g, (_match, chr: string | undefined) => (chr ? chr.toUpperCase() : ''))
    .replace(/^(.)/, (_match, chr: string) => chr.toLowerCase());
}

function bearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token === '' ? null : token;
}

function hasApiKeyCollection(payload: Payload): boolean {
  const collections = payload.collections as unknown as Record<string, unknown> | undefined;
  return Boolean(collections && collections[MCP_API_KEYS_COLLECTION]);
}

async function authenticate(req: Request, payload: Payload): Promise<AuthResult | null> {
  const token = bearerToken(req);
  if (token === null) return null;

  if (hasApiKeyCollection(payload)) {
    try {
      const secret = (payload as unknown as { secret?: unknown }).secret;
      if (typeof secret !== 'string' || secret === '') throw new Error('missing secret');
      const apiKeyIndex = createHmac('sha256', secret).update(token).digest('hex');
      const found = await payload.find({
        collection: MCP_API_KEYS_COLLECTION as never,
        depth: 1,
        limit: 1,
        pagination: false,
        where: { apiKeyIndex: { equals: apiKeyIndex } } as never,
      });
      const doc = found.docs[0] as unknown as JsonObject | undefined;
      const owner = doc?.user;
      if (doc && isObject(owner) && 'id' in owner) {
        // Constant-time re-check of the stored HMAC index against the presented key's index.
        const expected = Buffer.from(apiKeyIndex);
        const actual = Buffer.from(typeof doc.apiKeyIndex === 'string' ? doc.apiKeyIndex : '');
        if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
          return { user: { ...owner, collection: 'users', _strategy: 'mcp-api-key' }, accessSettings: doc };
        }
      }
    } catch {
      // Lookup failure falls through to JWT, which fails closed when the token is not a JWT.
    }
  }

  // Only the Authorization header is forwarded, so cookies can never authenticate.
  const headers = new Headers();
  headers.set('authorization', `Bearer ${token}`);
  try {
    const result = await payload.auth({ headers });
    return result.user ? { user: result.user, accessSettings: null } : null;
  } catch {
    return null;
  }
}

/** Reads the body while counting bytes. Cancels the stream and throws 413 once the cap is exceeded. */
async function readBodyBounded(req: Request): Promise<{ text: string; bytes: number }> {
  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
    await req.body?.cancel().catch(() => undefined);
    throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 4 MiB.');
  }
  if (!req.body) return { text: '', bytes: 0 };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 4 MiB.');
    }
    chunks.push(value);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), bytes: total };
}

/** Returns the PascalCase suffix and verb of a tool name, e.g. `deleteCustomEntries`. */
function parseDeleteTool(name: string): string | null {
  const match = /^delete([A-Za-z]+)$/.exec(name);
  if (!match) return null;
  const suffix = match[1] ?? '';
  return toCamelCase(suffix).replace(/[A-Z]/g, (chr) => `_${chr.toLowerCase()}`);
}

function buildGateRequest(
  payload: Payload,
  user: unknown,
  bytes: number,
  tool: { action: string; collection: string; isDelete: boolean },
  args: JsonObject,
  req: Request,
): JsonObject {
  const gate: JsonObject = {
    payload,
    user,
    rawBodyBytes: bytes,
    toolAction: tool.action,
    collection: tool.collection,
    isDelete: tool.isDelete,
  };
  const ids: Array<string | number> = [];
  const pushId = (value: unknown): void => {
    if (typeof value === 'string' || typeof value === 'number') ids.push(value);
  };
  pushId(args.id);
  if (Array.isArray(args.ids)) args.ids.forEach(pushId);
  if (ids.length > 0) gate.targetIds = ids;
  if (isObject(args.data) || Array.isArray(args.data)) gate.changes = args.data;
  if (isObject(args.where)) gate.where = args.where;
  if (typeof args.draft === 'boolean') gate.draft = args.draft;
  if (typeof args.locale === 'string') gate.locale = args.locale;
  const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const ip = forwarded || req.headers.get('x-real-ip') || undefined;
  if (ip) gate.ipAddress = ip;
  return gate;
}

function decisionToResponse(req: Request, id: RpcId, decision: GateDecisionLike): Response {
  const status = decision.status;
  if (status === 202) {
    const payload = {
      status: 'pending_review',
      code: 'PENDING_APPROVAL',
      aiBatchId: decision.aiBatchId,
      approvalId: decision.approvalId,
      ...(decision.count !== undefined ? { count: decision.count } : {}),
    };
    return send(req, 202, {
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
    });
  }
  if (status >= 200 && status < 300) {
    // Reads return the paginated result as is. Writes return the documents and the batch id for undo.
    const payload =
      decision.found !== undefined
        ? decision.found
        : {
            aiBatchId: decision.aiBatchId,
            collection: decision.collection,
            operation: decision.operation,
            purged: decision.purged ?? false,
            results: (decision.results ?? []).map((entry) => ({ id: entry.id, doc: entry.doc, auditLogId: entry.auditLogId })),
          };
    return send(req, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });
  }
  const { body } = rpcError(id, status, decision.code ?? 'ERROR', decision.message ?? 'Request rejected.');
  return send(req, status, body);
}

async function handleToolCall(
  req: Request,
  id: RpcId,
  name: unknown,
  rawArgs: unknown,
  ctx: { payload: Payload; auth: AuthResult; bytes: number },
): Promise<Response> {
  if (typeof name !== 'string') {
    const { body } = rpcError(id, 400, 'INVALID_PARAMS', 'Tool name is required.');
    return send(req, 400, body);
  }
  const args = isObject(rawArgs) ? rawArgs : {};
  const known = TOOLS_BY_NAME.get(name);
  let tool: { action: string; collection: string; isDelete: boolean };
  if (known) {
    const settings = ctx.auth.accessSettings;
    if (settings) {
      const group = settings[known.accessKey];
      if (!isObject(group) || group[known.action] !== true) {
        const { body } = rpcError(id, 403, 'FORBIDDEN', 'API key does not allow this tool.');
        return send(req, 403, body);
      }
    }
    tool = { action: known.action, collection: known.collection, isDelete: false };
  } else {
    const deleted = parseDeleteTool(name);
    if (deleted === null) {
      const { body } = rpcError(id, 400, 'UNKNOWN_TOOL', `Unknown tool: ${name.slice(0, 64)}.`);
      return send(req, 400, body);
    }
    // Delete is never advertised. The call still goes to the gate, which answers 403 DELETE_FORBIDDEN.
    tool = { action: 'delete', collection: deleted, isDelete: true };
  }
  const gateReq = buildGateRequest(ctx.payload, ctx.auth.user, ctx.bytes, tool, args, req);
  try {
    const decision = (await evaluateMcpRuleGate(gateReq as never)) as unknown as GateDecisionLike;
    return decisionToResponse(req, id, decision);
  } catch (error) {
    const status = isObject(error) && typeof error.status === 'number' ? error.status : 500;
    const code = isObject(error) && typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR';
    const message = status === 500 ? 'Internal error.' : error instanceof Error ? error.message : 'Request rejected.';
    const { body } = rpcError(id, status, code, message);
    return send(req, status, body);
  }
}

function listedTools(auth: AuthResult): JsonObject[] {
  return TOOLS.filter((tool) => {
    if (!auth.accessSettings) return true;
    const group = auth.accessSettings[tool.accessKey];
    return isObject(group) && group[tool.action] === true;
  }).map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }));
}

async function handleMessage(
  req: Request,
  message: unknown,
  ctx: { payload: Payload; auth: AuthResult; bytes: number },
): Promise<Response> {
  if (!isObject(message)) {
    const { status, body } = rpcError(null, 400, 'INVALID_REQUEST', 'Expected a JSON-RPC object.');
    return send(req, status, body);
  }
  const hasId = 'id' in message && (typeof message.id === 'string' || typeof message.id === 'number');
  const id: RpcId = hasId ? (message.id as string | number) : null;
  const method = message.method;
  const params = isObject(message.params) ? message.params : {};

  // Direct tool-call envelope: { tool | name, arguments }
  if (typeof method !== 'string') {
    const directName = message.tool ?? message.name;
    if (typeof directName === 'string') {
      return handleToolCall(req, id, directName, message.arguments ?? message.args, ctx);
    }
    const { status, body } = rpcError(id, 400, 'INVALID_REQUEST', 'Missing JSON-RPC method.');
    return send(req, status, body);
  }

  if (method.startsWith('notifications/')) return send(req, 202, null);

  switch (method) {
    case 'initialize':
      return send(req, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      });
    case 'ping':
      return send(req, 200, { jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return send(req, 200, { jsonrpc: '2.0', id, result: { tools: listedTools(ctx.auth) } });
    case 'resources/list':
      return send(req, 200, { jsonrpc: '2.0', id, result: { resources: [] } });
    case 'prompts/list':
      return send(req, 200, { jsonrpc: '2.0', id, result: { prompts: [] } });
    case 'tools/call':
      return handleToolCall(req, id, params.name, params.arguments, ctx);
    default: {
      const { status, body } = rpcError(id, 400, 'METHOD_NOT_FOUND', 'Method not found.');
      return send(req, status, body);
    }
  }
}

async function authorize(req: Request): Promise<{ payload: Payload; auth: AuthResult } | Response> {
  if (bearerToken(req) === null) return jsonError(401, 'UNAUTHORIZED', 'Bearer token required.');
  try {
    const payload = await getPayload({ config });
    const auth = await authenticate(req, payload);
    if (!auth) return jsonError(401, 'UNAUTHORIZED', 'Invalid bearer token.');
    return { payload, auth };
  } catch {
    return jsonError(503, 'SERVICE_UNAVAILABLE', 'Authentication is unavailable.');
  }
}

export async function POST(req: Request): Promise<Response> {
  try {
    const declared = req.headers.get('content-length');
    if (declared !== null && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
      await req.body?.cancel().catch(() => undefined);
      return jsonError(413, 'PAYLOAD_TOO_LARGE', 'Request body exceeds 4 MiB.');
    }
    const authorized = await authorize(req);
    if (authorized instanceof Response) {
      await req.body?.cancel().catch(() => undefined);
      return authorized;
    }
    let text: string;
    let bytes: number;
    try {
      ({ text, bytes } = await readBodyBounded(req));
    } catch (error) {
      if (error instanceof HttpError) return jsonError(error.status, error.code, error.message);
      throw error;
    }
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return jsonError(400, 'PARSE_ERROR', 'Invalid JSON.');
    }
    return await handleMessage(req, message, { ...authorized, bytes });
  } catch {
    return jsonError(500, 'INTERNAL_ERROR', 'Internal error.');
  }
}

export async function GET(req: Request): Promise<Response> {
  const authorized = await authorize(req);
  if (authorized instanceof Response) return authorized;
  if (!wantsEventStream(req)) return jsonError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
  return new Response(': connected\n\n', {
    status: 200,
    headers: { ...BASE_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' },
  });
}

export async function DELETE(req: Request): Promise<Response> {
  const authorized = await authorize(req);
  if (authorized instanceof Response) return authorized;
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { ...BASE_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  });
}
