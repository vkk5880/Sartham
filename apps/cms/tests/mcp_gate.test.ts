/** Task 6.7.2: Streamable HTTP MCP gateway at /api/mcp. The 6.7.1 modules and Payload are doubled here. */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { gate, locks, fakePayload } = vi.hoisted(() => {
  const payload = {
    secret: 'test-secret',
    collections: {} as Record<string, unknown>,
    find: vi.fn(),
    auth: vi.fn(),
  };
  return {
    gate: { evaluateMcpRuleGate: vi.fn(), MCP_MAX_PAYLOAD_BYTES: 4 * 1024 * 1024 },
    locks: { assertDocumentNotLocked: vi.fn(async () => undefined) },
    fakePayload: payload,
  };
});

vi.mock('@/lib/ai/ruleGate', () => gate);
vi.mock('@/lib/ai/documentLocks', () => locks);
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('payload', () => ({ getPayload: vi.fn(async () => fakePayload) }));

import { DELETE, GET, MCP_GATEWAY_PLUGIN_CONFIG, POST, dynamic } from '@/app/(payload)/api/mcp/route';
import { shouldBlockPathForMode, type CmsMode } from '@/lib/cms-mode';

const URL_MCP = 'http://localhost:3000/api/mcp';
const NINE_TOOLS = [
  'findPages',
  'createPages',
  'updatePages',
  'findPosts',
  'createPosts',
  'updatePosts',
  'findCustomEntries',
  'createCustomEntries',
  'updateCustomEntries',
];
const USER = { id: 7, email: 'a@b.c', role: 'editor', collection: 'users' };

function assertHeaders(res: Response): void {
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  expect(res.headers.get('vary')).toBe('Authorization');
}

function rpc(method: string, params?: unknown, id: number | undefined = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params });
}

function post(body: string, headers: Record<string, string> = {}): Promise<Response> {
  return POST(
    new Request(URL_MCP, {
      method: 'POST',
      body,
      headers: { authorization: 'Bearer jwt-token', 'content-type': 'application/json', ...headers },
    }),
  );
}

function callTool(name: string, args: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return post(rpc('tools/call', { name, arguments: args }), headers);
}

beforeEach(() => {
  fakePayload.collections = {};
  fakePayload.find.mockReset();
  fakePayload.auth.mockReset();
  fakePayload.auth.mockResolvedValue({ user: USER });
  gate.evaluateMcpRuleGate.mockReset();
  gate.evaluateMcpRuleGate.mockResolvedValue({ status: 200, code: 'OK', message: 'OK', collection: 'posts', operation: 'find', results: [], found: { docs: [] }, purged: false });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('exports and plugin config', () => {
  it('is force-dynamic', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  it('enables no delete tool and only find/create/update for three collections', () => {
    const collections = (MCP_GATEWAY_PLUGIN_CONFIG.collections ?? {}) as Record<
      string,
      { enabled: Record<string, boolean> }
    >;
    expect(Object.keys(collections).sort()).toEqual(['custom_entries', 'pages', 'posts']);
    for (const entry of Object.values(collections)) {
      expect(entry.enabled.delete).toBe(false);
      expect(entry.enabled).toMatchObject({ find: true, create: true, update: true });
    }
  });

  it('pins @payloadcms/plugin-mcp exactly in the locked package.json', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@payloadcms/plugin-mcp']).toBe('3.94.2');
    expect(pkg.dependencies['@payloadcms/plugin-mcp']).not.toMatch(/[\^~]/);
  });
});

describe('CMS_MODE parity and response headers', () => {
  for (const mode of ['headless', 'studio', 'visual'] as CmsMode[]) {
    it(`/api/mcp is reachable and carries no-store headers in ${mode}`, async () => {
      vi.stubEnv('CMS_MODE', mode);
      expect(shouldBlockPathForMode('/api/mcp', mode)).toBe(false);
      const res = await post(rpc('ping'));
      expect(res.status).toBe(200);
      assertHeaders(res);
      assertHeaders(await GET(new Request(URL_MCP, { headers: { authorization: 'Bearer t' } })));
      assertHeaders(await DELETE(new Request(URL_MCP, { method: 'DELETE', headers: { authorization: 'Bearer t' } })));
    });
  }

  it('sets headers on 401, 400, 405, 413, 202, SSE and gate errors', async () => {
    const responses = [
      await POST(new Request(URL_MCP, { method: 'POST', body: rpc('ping') })),
      await post('not json'),
      await GET(new Request(URL_MCP, { headers: { authorization: 'Bearer t' } })),
      await GET(new Request(URL_MCP, { headers: { authorization: 'Bearer t', accept: 'text/event-stream' } })),
      await post(rpc('notifications/initialized', undefined, undefined)),
      await post(rpc('ping'), { accept: 'text/event-stream' }),
      await post(rpc('ping'), { 'content-length': String(5 * 1024 * 1024) }),
      await DELETE(new Request(URL_MCP, { method: 'DELETE' })),
    ];
    for (const res of responses) assertHeaders(res);
    expect(responses.map((r) => r.status)).toEqual([401, 400, 405, 200, 202, 200, 413, 401]);
  });
});

describe('authentication', () => {
  it('rejects a cookie-only request with 401 on every method', async () => {
    const headers = { cookie: 'payload-token=abc' };
    const results = [
      await POST(new Request(URL_MCP, { method: 'POST', body: rpc('ping'), headers })),
      await GET(new Request(URL_MCP, { headers })),
      await DELETE(new Request(URL_MCP, { method: 'DELETE', headers })),
    ];
    expect(results.map((r) => r.status)).toEqual([401, 401, 401]);
    expect(fakePayload.auth).not.toHaveBeenCalled();
  });

  it('forwards only the Authorization header to payload.auth', async () => {
    await post(rpc('ping'), { cookie: 'payload-token=evil', origin: 'https://x.test' });
    const arg = fakePayload.auth.mock.calls[0]?.[0] as { headers: Headers };
    expect([...arg.headers.keys()]).toEqual(['authorization']);
    expect(arg.headers.get('authorization')).toBe('Bearer jwt-token');
  });

  it('returns 401 when the JWT does not resolve a user', async () => {
    fakePayload.auth.mockResolvedValue({ user: null });
    const res = await post(rpc('ping'));
    expect(res.status).toBe(401);
    assertHeaders(res);
  });

  it('authenticates via an MCP API key (HMAC apiKeyIndex) when the collection exists', async () => {
    fakePayload.collections = { 'payload-mcp-api-keys': {} };
    const index = createHmac('sha256', 'test-secret').update('key-123').digest('hex');
    fakePayload.find.mockResolvedValue({
      docs: [{ apiKeyIndex: index, user: { id: 9, role: 'editor' }, pages: { find: true, create: false, update: false } }],
    });
    const res = await callTool('findPages', {}, { authorization: 'Bearer key-123' });
    expect(res.status).toBe(200);
    const findArg = fakePayload.find.mock.calls[0]?.[0] as { collection: string; where: unknown };
    expect(findArg.collection).toBe('payload-mcp-api-keys');
    expect(findArg.where).toEqual({ apiKeyIndex: { equals: index } });
    expect(fakePayload.auth).not.toHaveBeenCalled();
    const gateArg = gate.evaluateMcpRuleGate.mock.calls[0]?.[0] as { user: { id: number; _strategy: string } };
    expect(gateArg.user).toMatchObject({ id: 9, _strategy: 'mcp-api-key' });

    const denied = await callTool('createPages', { data: {} }, { authorization: 'Bearer key-123' });
    expect(denied.status).toBe(403);
    expect(gate.evaluateMcpRuleGate).toHaveBeenCalledTimes(1);

    const list = (await (await post(rpc('tools/list'), { authorization: 'Bearer key-123' })).json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(list.result.tools.map((t) => t.name)).toEqual(['findPages']);
  });

  it('falls back to JWT when the key is unknown, and skips the key lookup without the collection', async () => {
    fakePayload.collections = { 'payload-mcp-api-keys': {} };
    fakePayload.find.mockResolvedValue({ docs: [] });
    expect((await post(rpc('ping'))).status).toBe(200);
    expect(fakePayload.auth).toHaveBeenCalledTimes(1);

    fakePayload.collections = {};
    fakePayload.find.mockClear();
    expect((await post(rpc('ping'))).status).toBe(200);
    expect(fakePayload.find).not.toHaveBeenCalled();
  });
});

describe('JSON-RPC methods', () => {
  it('answers initialize', async () => {
    const res = await post(rpc('initialize', { protocolVersion: '2025-03-26' }));
    const body = (await res.json()) as { jsonrpc: string; id: number; result: { serverInfo: unknown; capabilities: unknown } };
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(body).toMatchObject({ jsonrpc: '2.0', id: 1 });
    expect(body.result.capabilities).toHaveProperty('tools');
  });

  it('answers notifications/initialized with 202 and an empty body', async () => {
    const res = await post(rpc('notifications/initialized', undefined, undefined));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe('');
  });

  it('answers ping, resources/list and prompts/list', async () => {
    expect(await (await post(rpc('ping'))).json()).toMatchObject({ result: {} });
    expect(await (await post(rpc('resources/list'))).json()).toMatchObject({ result: { resources: [] } });
    expect(await (await post(rpc('prompts/list'))).json()).toMatchObject({ result: { prompts: [] } });
  });

  it('lists exactly the nine tools with JSON-Schema inputs and no delete', async () => {
    const body = (await (await post(rpc('tools/list'))).json()) as {
      result: { tools: Array<{ name: string; inputSchema: { type: string; properties: object } }> };
    };
    expect(body.result.tools.map((t) => t.name)).toEqual(NINE_TOOLS);
    for (const tool of body.result.tools) {
      expect(tool.inputSchema.type).toBe('object');
      expect(Object.keys(tool.inputSchema.properties).length).toBeGreaterThan(0);
    }
    expect(body.result.tools.some((t) => /delete/i.test(t.name))).toBe(false);
  });

  it('rejects an unknown method and unknown tool with 400', async () => {
    expect((await post(rpc('bogus/method'))).status).toBe(400);
    expect((await callTool('dropEverything', {})).status).toBe(400);
    expect(gate.evaluateMcpRuleGate).not.toHaveBeenCalled();
  });

  it('accepts the direct tool-call envelope', async () => {
    const res = await post(JSON.stringify({ tool: 'findPosts', arguments: { limit: 2 } }));
    expect(res.status).toBe(200);
    expect(gate.evaluateMcpRuleGate).toHaveBeenCalledWith(
      expect.objectContaining({ toolAction: 'find', collection: 'posts' }),
    );
  });
});

describe('SSE negotiation', () => {
  it('returns text/event-stream for POST when Accept prefers it', async () => {
    const res = await post(rpc('ping'), { accept: 'text/event-stream, application/json' });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    expect(text).toContain('event: message');
    expect(JSON.parse(text.split('data: ')[1] ?? '{}')).toMatchObject({ jsonrpc: '2.0', id: 1 });
  });

  it('returns JSON when Accept prefers application/json', async () => {
    const res = await post(rpc('ping'), { accept: 'application/json, text/event-stream' });
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('GET: 200 event-stream with the Accept header, otherwise 405 JSON-RPC error', async () => {
    const sse = await GET(new Request(URL_MCP, { headers: { authorization: 'Bearer t', accept: 'text/event-stream' } }));
    expect(sse.status).toBe(200);
    expect(sse.headers.get('content-type')).toContain('text/event-stream');
    const no = await GET(new Request(URL_MCP, { headers: { authorization: 'Bearer t' } }));
    expect(no.status).toBe(405);
    expect(await no.json()).toMatchObject({ jsonrpc: '2.0', error: { message: 'Method not allowed.' } });
  });

  it('DELETE returns 200 { ok: true }', async () => {
    const res = await DELETE(new Request(URL_MCP, { method: 'DELETE', headers: { authorization: 'Bearer t' } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe('body size limits', () => {
  it('returns 413 from Content-Length before auth or the gate run', async () => {
    const res = await post(rpc('ping'), { 'content-length': String(4 * 1024 * 1024 + 1) });
    expect(res.status).toBe(413);
    expect(gate.evaluateMcpRuleGate).not.toHaveBeenCalled();
    expect(fakePayload.auth).not.toHaveBeenCalled();
  });

  it('aborts an oversized streamed body early, without buffering it all, before the gate', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 50) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request(URL_MCP, {
      method: 'POST',
      body: stream,
      headers: { authorization: 'Bearer jwt-token' },
      duplex: 'half',
    } as RequestInit);
    const res = await POST(req);
    expect(res.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(20);
    expect(gate.evaluateMcpRuleGate).not.toHaveBeenCalled();
    assertHeaders(res);
  });

  it('accepts a body of exactly 4 MiB', async () => {
    const pad = 4 * 1024 * 1024 - rpc('ping', { p: '' }).length;
    const body = rpc('ping', { p: 'x'.repeat(pad) });
    expect(Buffer.byteLength(body)).toBe(4 * 1024 * 1024);
    expect((await post(body)).status).toBe(200);
  });
});

describe('tool call to gate mapping', () => {
  const cases: Array<[string, string, string]> = [
    ['findPages', 'find', 'pages'],
    ['createPages', 'create', 'pages'],
    ['updatePages', 'update', 'pages'],
    ['findPosts', 'find', 'posts'],
    ['createPosts', 'create', 'posts'],
    ['updatePosts', 'update', 'posts'],
    ['findCustomEntries', 'find', 'custom_entries'],
    ['createCustomEntries', 'create', 'custom_entries'],
    ['updateCustomEntries', 'update', 'custom_entries'],
  ];
  for (const [tool, action, collection] of cases) {
    it(`${tool} -> toolAction ${action}, collection ${collection}`, async () => {
      const res = await callTool(
        tool,
        { id: 5, ids: [6], data: { title: 'T' }, where: { slug: { equals: 'a' } }, draft: true, locale: 'en' },
        { 'x-forwarded-for': '203.0.113.9, 10.0.0.1' },
      );
      expect(res.status).toBe(200);
      const arg = gate.evaluateMcpRuleGate.mock.calls[0]?.[0];
      expect(arg).toMatchObject({
        payload: fakePayload,
        user: USER,
        toolAction: action,
        collection,
        isDelete: false,
        targetIds: [5, 6],
        changes: { title: 'T' },
        where: { slug: { equals: 'a' } },
        draft: true,
        locale: 'en',
        ipAddress: '203.0.113.9',
      });
      expect(arg.rawBodyBytes).toBeGreaterThan(0);
    });
  }

  it('passes an array of changes through as a batch', async () => {
    await callTool('createPosts', { data: [{ title: 'a' }, { title: 'b' }] });
    expect(gate.evaluateMcpRuleGate.mock.calls[0]?.[0].changes).toEqual([{ title: 'a' }, { title: 'b' }]);
  });

  it('wraps a 200 decision in an MCP content array', async () => {
    gate.evaluateMcpRuleGate.mockResolvedValue({
      status: 200,
      code: 'OK',
      message: '1 document(s) updated.',
      collection: 'posts',
      operation: 'update',
      aiBatchId: 'b1',
      results: [{ id: 1, doc: { id: 1, title: 'Changed' }, auditLogId: 9 }],
      purged: true,
    });
    const body = (await (await callTool('updatePosts', { id: 1, data: {} })).json()) as {
      result: { content: Array<{ type: string; text: string }> };
    };
    expect(body.result.content[0]?.type).toBe('text');
    expect(JSON.parse(body.result.content[0]?.text ?? '{}')).toEqual({
      aiBatchId: 'b1',
      collection: 'posts',
      operation: 'update',
      purged: true,
      results: [{ id: 1, doc: { id: 1, title: 'Changed' }, auditLogId: 9 }],
    });
  });

  it('returns the paginated read result of a find call', async () => {
    gate.evaluateMcpRuleGate.mockResolvedValue({
      status: 200,
      code: 'OK',
      message: 'OK',
      collection: 'posts',
      operation: 'find',
      results: [],
      found: { docs: [{ id: 7, title: 'Seven' }], totalDocs: 1 },
      purged: false,
    });
    const body = (await (await callTool('findPosts', {})).json()) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(body.result.content[0]?.text ?? '{}')).toEqual({ docs: [{ id: 7, title: 'Seven' }], totalDocs: 1 });
  });
});

describe('gate decision mapping', () => {
  const rejected: Array<[number, string]> = [
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [413, 'PAYLOAD_TOO_LARGE'],
    [423, 'DOCUMENT_LOCKED'],
    [400, 'BATCH_LIMIT_EXCEEDED'],
    [503, 'NODE_QUIESCING'],
  ];
  for (const [status, code] of rejected) {
    it(`maps ${status} ${code} to HTTP ${status} with a JSON-RPC error`, async () => {
      gate.evaluateMcpRuleGate.mockResolvedValue({ status, code, message: `msg ${code}` });
      const res = await callTool('updatePosts', { id: 1, data: {} });
      expect(res.status).toBe(status);
      assertHeaders(res);
      const body = (await res.json()) as { jsonrpc: string; error: { message: string; data: { code: string } } };
      expect(body.jsonrpc).toBe('2.0');
      expect(body.error.data.code).toBe(code);
      expect(body.error.message).toBe(`msg ${code}`);
    });
  }

  it('maps 202 PENDING_APPROVAL to a pending_review body with the batch and approval ids', async () => {
    gate.evaluateMcpRuleGate.mockResolvedValue({
      status: 202,
      code: 'PENDING_APPROVAL',
      aiBatchId: 'batch-1',
      approvalId: 'appr-1',
      count: 6,
    });
    const res = await callTool('updatePages', { ids: [1, 2, 3, 4, 5, 6], data: { title: 'x' } });
    expect(res.status).toBe(202);
    const text = await res.text();
    expect(text).toContain('pending_review');
    expect(text).toContain('batch-1');
    expect(text).toContain('appr-1');
  });

  it('maps 202 to an SSE body when Accept prefers event-stream', async () => {
    gate.evaluateMcpRuleGate.mockResolvedValue({ status: 202, code: 'PENDING_APPROVAL', aiBatchId: 'b', approvalId: 1 });
    const res = await callTool('updatePages', { ids: [1], data: {} }, { accept: 'text/event-stream' });
    expect(res.status).toBe(202);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(await res.text()).toContain('pending_review');
  });

  it('sends a client delete* tool call to the gate, which returns 403 DELETE_FORBIDDEN', async () => {
    gate.evaluateMcpRuleGate.mockResolvedValue({ status: 403, code: 'DELETE_FORBIDDEN', message: 'Delete is forbidden.' });
    const res = await callTool('deletePosts', { id: 1 });
    expect(res.status).toBe(403);
    expect(gate.evaluateMcpRuleGate).toHaveBeenCalledWith(
      expect.objectContaining({ toolAction: 'delete', isDelete: true, collection: 'posts' }),
    );
    const body = (await res.json()) as { error: { data: { code: string } } };
    expect(body.error.data.code).toBe('DELETE_FORBIDDEN');
    await callTool('deleteCustomEntries', { id: 1 });
    expect(gate.evaluateMcpRuleGate.mock.calls[1]?.[0].collection).toBe('custom_entries');
  });

  it('maps a thrown status error from the gate and hides unknown errors', async () => {
    gate.evaluateMcpRuleGate.mockRejectedValueOnce(Object.assign(new Error('locked'), { status: 423, code: 'DOCUMENT_LOCKED' }));
    expect((await callTool('updatePosts', { id: 1, data: {} })).status).toBe(423);
    gate.evaluateMcpRuleGate.mockRejectedValueOnce(new Error('secret db detail'));
    const res = await callTool('updatePosts', { id: 1, data: {} });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secret db detail');
  });

  it('never calls Payload write APIs itself', async () => {
    await callTool('createPosts', { data: { title: 'x' } });
    const writes = ['create', 'update', 'delete'] as const;
    for (const name of writes) expect((fakePayload as Record<string, unknown>)[name]).toBeUndefined();
  });
});
