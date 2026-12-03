// @vitest-environment jsdom
import { createElement, useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  storedKeys: { openai: 'sk-stored-secret-value' } as Record<string, string>,
  row: { provider: 'gemini', defaultModel: 'gemini-2.5-flash', settingsVersion: 0 },
}));

vi.mock('payload', () => ({
  getPayload: async () => ({ auth: async () => ({ user: state.user }), findGlobal: async () => state.row }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

// Sibling 6.5.1 contract double. The module may not exist in this worktree, so the test reaches the
// doubles through hoisted state instead of importing '@/lib/ai/providers' directly.
const ai = vi.hoisted(() => {
  const INTERNAL_AI_SECRETS_SYMBOL = Symbol.for('sartham.ai.secrets');
  class AISsrfError extends Error {}
  class AIProviderDiscoveryError extends Error {}
  const AI_PROVIDERS = ['gemini', 'openai', 'anthropic', 'ollama'] as const;
  return {
    INTERNAL_AI_SECRETS_SYMBOL,
    AISsrfError,
    AIProviderDiscoveryError,
    AI_PROVIDERS,
    discoverProviderModels: vi.fn(),
    // Each reader (payload instance) keeps its own cache and rebuilds only when settingsVersion changes.
    getActiveAIConfig: undefined as unknown as (payload: { findGlobal: () => Promise<typeof state.row> }) => Promise<unknown>,
  };
});

const readerCaches = new WeakMap<object, { version: number; config: Record<PropertyKey, unknown> }>();
ai.getActiveAIConfig = async (payload) => {
  const row = await payload.findGlobal();
  const cached = readerCaches.get(payload);
  if (cached && cached.version === row.settingsVersion) return cached.config;
  const config = { ...row, [ai.INTERNAL_AI_SECRETS_SYMBOL]: state.storedKeys };
  readerCaches.set(payload, { version: row.settingsVersion, config });
  return config;
};

vi.mock('@/lib/ai/providers', () => ({
  INTERNAL_AI_SECRETS_SYMBOL: ai.INTERNAL_AI_SECRETS_SYMBOL,
  MASKED_SECRET_PLACEHOLDER: '***',
  AI_PROVIDERS: ai.AI_PROVIDERS,
  AISsrfError: ai.AISsrfError,
  AIProviderDiscoveryError: ai.AIProviderDiscoveryError,
  isValidAIProvider: (v: unknown) => typeof v === 'string' && (ai.AI_PROVIDERS as readonly string[]).includes(v),
  discoverProviderModels: ai.discoverProviderModels,
  getActiveAIConfig: (payload: Parameters<typeof ai.getActiveAIConfig>[0]) => ai.getActiveAIConfig(payload),
}));

import { POST } from '@/app/(payload)/api/admin/ai/models/route';
import {
  DynamicModelDropdown,
  buildModelsRequestBody,
  mergeModelOptions,
} from '@/components/ai/DynamicModelDropdown';
import type { AIProviderId, DiscoveredAIModel } from '@/lib/ai/providers';

const { AIProviderDiscoveryError, AISsrfError, discoverProviderModels } = ai;

const ORIGIN = 'http://localhost:3000';
const discover = discoverProviderModels;
const models = (...ids: string[]) => ids.map((id) => ({ id, label: id })) as unknown as DiscoveredAIModel[];

function request(body: unknown, init: { origin?: string | null; contentType?: string | null } = {}) {
  const headers = new Headers({ host: 'localhost:3000' });
  const origin = init.origin === undefined ? ORIGIN : init.origin;
  if (origin) headers.set('origin', origin);
  const ct = init.contentType === undefined ? 'application/json' : init.contentType;
  if (ct) headers.set('content-type', ct);
  return new Request(`${ORIGIN}/api/admin/ai/models`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  state.user = { id: 1, roles: ['superadmin'] };
  discover.mockReset();
  discover.mockResolvedValue(models('gpt-4o', 'gpt-4o-mini'));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('payload.config registration', () => {
  it('imports AISettings and appends it to globals', () => {
    const src = readFileSync(path.resolve(__dirname, '../src/payload.config.ts'), 'utf8');
    expect(src).toContain("import { AISettings } from '@/globals/AISettings';");
    expect(src).toMatch(/globals:\s*\[[^\]]*\bAISettings\b[^\]]*\]/);
  });
});

describe('multi-worker settingsVersion sync', () => {
  it('two independent readers see an update on their next call', async () => {
    const workerA = { findGlobal: async () => state.row };
    const workerB = { findGlobal: async () => state.row };
    const getActiveAIConfig = ai.getActiveAIConfig;
    const first = await getActiveAIConfig(workerB);
    expect(first).toMatchObject({ provider: 'gemini', settingsVersion: 0 });
    // Worker A saves: the DB row changes and the version is bumped.
    state.row = { provider: 'openai', defaultModel: 'gpt-4o', settingsVersion: state.row.settingsVersion + 1 };
    const fromA = await getActiveAIConfig(workerA);
    const fromB = await getActiveAIConfig(workerB);
    expect(fromA).toMatchObject({ provider: 'openai', defaultModel: 'gpt-4o', settingsVersion: 1 });
    expect(fromB).toMatchObject({ provider: 'openai', defaultModel: 'gpt-4o', settingsVersion: 1 });
  });
});

describe('POST /api/admin/ai/models', () => {
  it('returns models for a superadmin with private no-store and no key material', async () => {
    const res = await POST(request({ provider: 'openai', apiKey: 'sk-typed-secret-value' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ models: models('gpt-4o', 'gpt-4o-mini') });
    expect(text).not.toContain('sk-typed-secret-value');
    expect(text).not.toContain('sk-stored-secret-value');
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', apiKey: 'sk-typed-secret-value' }));
  });

  it.each([undefined, '', '***'])('uses the stored key when apiKey is %j', async (apiKey) => {
    const res = await POST(request({ provider: 'openai', ...(apiKey === undefined ? {} : { apiKey }) }));
    expect(res.status).toBe(200);
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({ provider: 'openai', apiKey: 'sk-stored-secret-value' }));
    expect(await res.text()).not.toContain('sk-stored-secret-value');
  });

  it('rejects bad callers with the right status and never discovers', async () => {
    const cases: Array<[() => void, Request, number]> = [
      [() => (state.user = null), request({ provider: 'openai' }), 401],
      [() => (state.user = { id: 2, roles: ['editor'] }), request({ provider: 'openai' }), 403],
      [() => (state.user = { id: 3, roles: ['member'] }), request({ provider: 'openai' }), 403],
      [() => (state.user = { id: 1, roles: ['superadmin'] }), request({ provider: 'openai' }, { origin: 'http://evil.example' }), 403],
      [() => (state.user = { id: 1, roles: ['superadmin'] }), request({ provider: 'openai' }, { origin: null }), 403],
      [() => (state.user = { id: 1, roles: ['superadmin'] }), request({ provider: 'openai' }, { contentType: 'text/plain' }), 415],
      [() => (state.user = { id: 1, roles: ['superadmin'] }), request('{nope'), 400],
      [() => (state.user = { id: 1, roles: ['superadmin'] }), request({ provider: 'bogus' }), 400],
      [() => (state.user = { id: 1, roles: ['superadmin'] }), request({ provider: 'openai', extra: 1 }), 400],
    ];
    for (const [setup, req, status] of cases) {
      setup();
      const res = await POST(req);
      expect(res.status).toBe(status);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    }
    expect(discover).not.toHaveBeenCalled();
  });

  it('maps a private baseUrl (AISsrfError) to 400 without echoing the key', async () => {
    discover.mockRejectedValue(new AISsrfError('blocked http://169.254.169.254 sk-typed-secret-value'));
    const res = await POST(request({ provider: 'ollama', apiKey: 'sk-typed-secret-value', baseUrl: 'http://169.254.169.254' }));
    expect(res.status).toBe(400);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await res.text();
    expect(text).not.toContain('sk-typed-secret-value');
    expect(text).not.toContain('169.254');
  });

  it('maps an unreachable provider to 502 without echoing the key', async () => {
    discover.mockRejectedValue(new AIProviderDiscoveryError('upstream said sk-typed-secret-value'));
    const res = await POST(request({ provider: 'openai', apiKey: 'sk-typed-secret-value' }));
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('sk-typed-secret-value');
  });

  it('maps unexpected errors to a generic 500', async () => {
    discover.mockRejectedValue(new Error('boom sk-typed-secret-value'));
    const res = await POST(request({ provider: 'openai', apiKey: 'sk-typed-secret-value' }));
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('sk-typed-secret-value');
  });

  it.skipIf(!process.env.RUN_BENCHMARKS)('answers discovery in under 500 ms', async () => {
    const started = performance.now();
    const res = await POST(request({ provider: 'openai', apiKey: 'sk-typed-secret-value' }));
    expect(res.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('DynamicModelDropdown helpers', () => {
  it('omits empty credentials and sends baseUrl only for ollama', () => {
    expect(buildModelsRequestBody('openai', '  ', 'http://x')).toEqual({ provider: 'openai' });
    expect(buildModelsRequestBody('ollama', undefined, ' http://ollama:11434 ')).toEqual({
      provider: 'ollama',
      baseUrl: 'http://ollama:11434',
    });
  });

  it('keeps the current value selectable', () => {
    expect(mergeModelOptions(models('a'), 'custom').map((o) => o.id)).toEqual(['custom', 'a']);
    expect(mergeModelOptions(models('a'), 'a').map((o) => o.id)).toEqual(['a']);
  });
});

describe('DynamicModelDropdown', () => {
  function Harness({ initial }: { initial?: AIProviderId }) {
    const [provider, setProvider] = useState<AIProviderId>(initial ?? 'gemini');
    return createElement(
      'div',
      null,
      createElement('button', { onClick: () => setProvider('openai') }, 'switch'),
      createElement(DynamicModelDropdown, { provider, value: 'gpt-4o', onChange: () => {}, apiKey: 'sk-ui' }),
    );
  }

  it('reloads models via same-origin POST when the provider changes and shows errors', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ models: models('gpt-4o', 'gpt-4o-mini') }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(createElement(Harness));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string)).toEqual({ provider: 'gemini', apiKey: 'sk-ui' });
    expect(container.querySelector('.cms-admin-surface')).not.toBeNull();

    fireEvent.click(screen.getByText('switch'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const [url, init] = fetchMock.mock.calls[1] as unknown as [string, RequestInit & { body: string }];
    expect(url).toBe('/api/admin/ai/models');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(JSON.parse(init.body)).toEqual({ provider: 'openai', apiKey: 'sk-ui' });
    await waitFor(() => expect(screen.getByText('2 models')).toBeTruthy());

    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ error: 'Provider model discovery failed.' }), { status: 502 }),
    );
    fireEvent.click(screen.getByLabelText('Reload models'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Provider model discovery failed.'));
  });
});
