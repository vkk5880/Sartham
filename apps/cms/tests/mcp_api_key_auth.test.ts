import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { gate, fakePayload } = vi.hoisted(() => ({
  gate: { evaluateMcpRuleGate: vi.fn(), MCP_MAX_PAYLOAD_BYTES: 4 * 1024 * 1024 },
  fakePayload: { secret: 's3cret', collections: {} as Record<string, unknown>, find: vi.fn(), auth: vi.fn() },
}));

vi.mock('@/lib/ai/ruleGate', () => gate);
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('payload', () => ({ getPayload: vi.fn(async () => fakePayload) }));

import { POST } from '@/app/(payload)/api/mcp/route';
import { MCP_PLUGIN_OPTIONS } from '@/lib/ai/mcpPlugin';

const call = (key: string, method = 'tools/list') =>
  POST(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  fakePayload.collections = { 'payload-mcp-api-keys': {} };
  fakePayload.auth.mockResolvedValue({ user: null });
});

describe('/api/mcp API-key auth', () => {
  it('accepts a valid API key and lists only the enabled tools', async () => {
    const index = createHmac('sha256', 's3cret').update('key-1').digest('hex');
    fakePayload.find.mockResolvedValue({
      docs: [{ apiKeyIndex: index, user: { id: 9 }, pages: { find: true }, posts: { find: false } }],
    });
    const res = await call('key-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual(['findPages']);
    expect(fakePayload.find.mock.calls[0]![0].where.apiKeyIndex.equals).toBe(index);
    expect(fakePayload.auth).not.toHaveBeenCalled();
  });

  it('denies a tool call the key does not allow before the rule gate', async () => {
    const index = createHmac('sha256', 's3cret').update('key-2').digest('hex');
    fakePayload.find.mockResolvedValue({ docs: [{ apiKeyIndex: index, user: { id: 9 }, pages: { find: true } }] });
    const res = await POST(
      new Request('http://localhost/api/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'createPosts', arguments: { data: {} } } }),
        headers: { authorization: 'Bearer key-2', 'content-type': 'application/json' },
      }),
    );
    expect(res.status).toBe(403);
    expect(gate.evaluateMcpRuleGate).not.toHaveBeenCalled();
  });

  it('rejects an unknown key (falls through to JWT, which fails) with 401', async () => {
    fakePayload.find.mockResolvedValue({ docs: [] });
    expect((await call('nope')).status).toBe(401);
  });

  it('rejects a stored index that does not match the presented key', async () => {
    fakePayload.find.mockResolvedValue({ docs: [{ apiKeyIndex: 'f'.repeat(64), user: { id: 9 } }] });
    expect((await call('key-3')).status).toBe(401);
  });

  it('still accepts a JWT bearer token', async () => {
    fakePayload.find.mockResolvedValue({ docs: [] });
    fakePayload.auth.mockResolvedValue({ user: { id: 1, role: 'editor' } });
    expect((await call('jwt')).status).toBe(200);
  });
});

describe('MCP plugin options', () => {
  it('expose only pages, posts and custom_entries with delete disabled', () => {
    const collections = (MCP_PLUGIN_OPTIONS as unknown as { collections: Record<string, { enabled: { delete: boolean } }> }).collections;
    expect(Object.keys(collections).sort()).toEqual(['custom_entries', 'pages', 'posts']);
    for (const c of Object.values(collections)) expect(c.enabled.delete).toBe(false);
  });
});
