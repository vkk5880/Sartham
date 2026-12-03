import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AICryptoConfigError,
  AIProviderDiscoveryError,
  AISecretDecryptError,
  AISsrfError,
  INTERNAL_AI_SECRETS_SYMBOL,
  clearActiveAIConfigCache,
  decryptProviderSecret,
  discoverProviderModels,
  encryptProviderSecret,
  getActiveAIConfig,
  maskProviderSecret,
  validateProviderEndpointUrl,
  type DnsLookupFn,
} from '@/lib/ai/providers';
import {
  AISettings,
  AISettingsAfterReadHook,
  AISettingsBeforeChangeHook,
  AISettingsBeforeValidateHook,
} from '@/globals/AISettings';

const SECRET = 'unit-test-secret-0123456789abcdef0123456789';
const PLAINTEXT = 'sk-live-super-secret-plaintext-key';

const publicDns: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** In-memory stand-in for the DB adapter row, shared by independent "workers". */
function fakeDb(row: Record<string, unknown>) {
  const findGlobal = vi.fn(async (args: { select?: Record<string, boolean> }) =>
    args.select ? { settingsVersion: row.settingsVersion } : structuredClone(row),
  );
  return { db: { findGlobal }, findGlobal };
}

const originalEnv = { ...process.env };

beforeEach(() => {
  process.env.PAYLOAD_SECRET = SECRET;
  delete process.env.AI_ENCRYPTION_KEY;
  delete process.env.AI_ALLOW_LOCAL_OLLAMA;
  clearActiveAIConfigCache();
});

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('AES-256-GCM envelope', () => {
  it('round trips and stores no plaintext', () => {
    const envelope = encryptProviderSecret(PLAINTEXT);
    expect(envelope).toMatchObject({ v: 1, alg: 'aes-256-gcm' });
    expect(Buffer.from(envelope.iv, 'base64')).toHaveLength(12);
    expect(JSON.stringify(envelope)).not.toContain(PLAINTEXT);
    expect(decryptProviderSecret(envelope)).toBe(PLAINTEXT);
    expect(encryptProviderSecret(PLAINTEXT).iv).not.toBe(envelope.iv);
  });

  it('prefers AI_ENCRYPTION_KEY over PAYLOAD_SECRET', () => {
    const envelope = encryptProviderSecret(PLAINTEXT);
    process.env.AI_ENCRYPTION_KEY = 'a-different-ai-key-0123456789abcdef';
    expect(() => decryptProviderSecret(envelope)).toThrow(AISecretDecryptError);
  });

  it('fails closed on tampered authTag, ciphertext and malformed envelopes', () => {
    const envelope = encryptProviderSecret(PLAINTEXT);
    const flip = (b64: string) => {
      const buf = Buffer.from(b64, 'base64');
      buf[0] = (buf[0] ?? 0) ^ 0xff;
      return buf.toString('base64');
    };
    expect(() => decryptProviderSecret({ ...envelope, authTag: flip(envelope.authTag) })).toThrow(AISecretDecryptError);
    expect(() => decryptProviderSecret({ ...envelope, ciphertext: flip(envelope.ciphertext) })).toThrow(
      AISecretDecryptError,
    );
    expect(() => decryptProviderSecret('not json')).toThrow(AISecretDecryptError);
    expect(() => decryptProviderSecret({ v: 2 } as never)).toThrow(AISecretDecryptError);
  });

  it('throws AICryptoConfigError in production without a secret', () => {
    delete process.env.PAYLOAD_SECRET;
    (process.env as Record<string, string>).NODE_ENV = 'production';
    expect(() => encryptProviderSecret('x')).toThrow(AICryptoConfigError);
  });

  it('masks secrets', () => {
    expect(maskProviderSecret(PLAINTEXT)).toBe('***');
    expect(maskProviderSecret('')).toBe('');
    expect(maskProviderSecret(null)).toBe('');
    expect(maskProviderSecret(undefined)).toBe('');
  });
});

describe('AISettings hooks', () => {
  const noReq = { payload: {} };

  it('encrypts plaintext keys in beforeValidate and beforeChange with no plaintext stored', async () => {
    const validated = (await AISettingsBeforeValidateHook({
      data: { apiKeys: { openai: PLAINTEXT } },
      originalDoc: { settingsVersion: 4 },
      req: noReq,
    } as never)) as { apiKeys: Record<string, unknown> };
    expect(JSON.stringify(validated)).not.toContain(PLAINTEXT);

    const changed = (await AISettingsBeforeChangeHook({
      data: validated,
      originalDoc: { settingsVersion: 4 },
      req: noReq,
    } as never)) as { apiKeys: Record<string, unknown>; settingsVersion: number };
    expect(JSON.stringify(changed)).not.toContain(PLAINTEXT);
    expect(decryptProviderSecret(changed.apiKeys.openai as never)).toBe(PLAINTEXT);
    expect(changed.apiKeys.gemini).toBeNull();
    expect(changed.settingsVersion).toBe(5);
  });

  it('keeps the stored envelope when the masked placeholder is submitted', async () => {
    const stored = encryptProviderSecret(PLAINTEXT);
    const { db } = fakeDb({ apiKeys: { gemini: stored } });
    const out = (await AISettingsBeforeChangeHook({
      data: { apiKeys: { gemini: '***' } },
      originalDoc: { settingsVersion: 1, apiKeys: { gemini: '***' } },
      req: { payload: { db } },
    } as never)) as { apiKeys: Record<string, unknown> };
    expect(out.apiKeys.gemini).toEqual(stored);
  });

  it('rejects forged envelopes and increments settingsVersion from 0 by exactly 1', async () => {
    await expect(
      AISettingsBeforeChangeHook({
        data: { apiKeys: { gemini: { v: 1, alg: 'aes-256-gcm', iv: 'AAAA', ciphertext: 'AAAA', authTag: 'AAAA' } } },
        originalDoc: {},
        req: noReq,
      } as never),
    ).rejects.toThrow();
    const out = (await AISettingsBeforeChangeHook({ data: {}, originalDoc: {}, req: noReq } as never)) as {
      settingsVersion: number;
    };
    expect(out.settingsVersion).toBe(1);
  });

  it('afterRead masks every key and honours only the server raw flag', () => {
    const doc = {
      provider: 'openai',
      apiKeys: { gemini: encryptProviderSecret('a'), openai: encryptProviderSecret('b') },
    };
    const masked = AISettingsAfterReadHook({ doc, context: {} } as never) as { apiKeys: Record<string, string> };
    expect(masked.apiKeys).toEqual({ gemini: '***', openai: '***', anthropic: '', ollama: '' });
    expect(JSON.stringify(masked)).not.toContain('ciphertext');
  });

  it('declares the shared field shape', () => {
    expect(AISettings.slug).toBe('ai-settings');
    expect(AISettings.dbName).toBe('ai_settings');
    const names = AISettings.fields.map((f) => ('name' in f ? f.name : ''));
    expect(names).toEqual(['provider', 'defaultModel', 'ollamaBaseUrl', 'apiKeys', 'settingsVersion']);
  });
});

describe('AISettings RBAC', () => {
  const access = AISettings.access as unknown as Record<'read' | 'update', (a: { req: unknown }) => unknown>;
  for (const op of ['read', 'update'] as const) {
    it(`${op}: superadmin only`, () => {
      expect(access[op]({ req: { user: { roles: ['superadmin'] } } })).toBe(true);
      expect(access[op]({ req: { user: { roles: ['editor'] } } })).toBe(false);
      expect(access[op]({ req: { user: { roles: ['member'] } } })).toBe(false);
      expect(access[op]({ req: { user: null } })).toBe(false);
      expect(access[op]({ req: {} })).toBe(false);
    });
  }
});

describe('SSRF validation', () => {
  it.each([
    'http://169.254.169.254/latest/meta-data',
    'http://127.0.0.1:11434',
    'http://10.0.0.5',
    'http://172.16.0.1',
    'http://192.168.1.1',
    'http://0.0.0.0',
    'http://localhost:11434',
    'http://[::1]:11434',
    'http://[::ffff:127.0.0.1]',
    'http://[fd00::1]',
    'http://[fe80::1]',
    'http://2130706433',
    'http://0x7f.0.0.1',
    'http://0177.0.0.1',
    'http://metadata.google.internal',
    'ftp://example.com',
    'file:///etc/passwd',
    'https://user:pass@example.com',
    'not a url',
  ])('rejects %s', async (url) => {
    await expect(validateProviderEndpointUrl(url, { provider: 'ollama', dnsLookup: publicDns })).rejects.toBeInstanceOf(
      AISsrfError,
    );
  });

  it('rejects DNS rebinding when any answer is private', async () => {
    const rebinding: DnsLookupFn = async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.1.2.3', family: 4 },
    ];
    await expect(
      validateProviderEndpointUrl('https://ollama.example.com', { provider: 'ollama', dnsLookup: rebinding }),
    ).rejects.toBeInstanceOf(AISsrfError);
  });

  it('accepts a public host', async () => {
    const url = await validateProviderEndpointUrl('https://ollama.example.com:11434', {
      provider: 'ollama',
      dnsLookup: publicDns,
    });
    expect(url.hostname).toBe('ollama.example.com');
  });

  it('allows ollama loopback only with AI_ALLOW_LOCAL_OLLAMA outside production', async () => {
    await expect(validateProviderEndpointUrl('http://127.0.0.1:11434', { provider: 'ollama' })).rejects.toBeInstanceOf(
      AISsrfError,
    );
    process.env.AI_ALLOW_LOCAL_OLLAMA = 'true';
    await expect(validateProviderEndpointUrl('http://127.0.0.1:11434', { provider: 'ollama' })).resolves.toBeInstanceOf(
      URL,
    );
    await expect(validateProviderEndpointUrl('http://127.0.0.1:11434', { provider: 'openai' })).rejects.toBeInstanceOf(
      AISsrfError,
    );
    await expect(validateProviderEndpointUrl('http://10.0.0.5', { provider: 'ollama' })).rejects.toBeInstanceOf(
      AISsrfError,
    );
    (process.env as Record<string, string>).NODE_ENV = 'production';
    await expect(validateProviderEndpointUrl('http://127.0.0.1:11434', { provider: 'ollama' })).rejects.toBeInstanceOf(
      AISsrfError,
    );
  });
});

describe('discoverProviderModels', () => {
  it('normalizes Gemini and keeps the key out of the URL', async () => {
    const fetchImpl = vi.fn(async () =>
      json({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
        ],
      }),
    );
    const models = await discoverProviderModels({ provider: 'gemini', apiKey: 'KEY123', fetchImpl });
    expect(models.map((m) => m.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).not.toContain('KEY123');
    expect(init.headers['x-goog-api-key']).toBe('KEY123');
  });

  it('normalizes OpenAI', async () => {
    const fetchImpl = vi.fn(async () => json({ data: [{ id: 'gpt-4o' }, { id: 'gpt-4.1' }] }));
    const models = await discoverProviderModels({ provider: 'openai', apiKey: 'k', fetchImpl });
    expect(models.map((m) => m.id)).toEqual(['gpt-4.1', 'gpt-4o']);
    expect(models.every((m) => m.provider === 'openai')).toBe(true);
  });

  it('normalizes Anthropic with the required headers', async () => {
    const fetchImpl = vi.fn(async () => json({ data: [{ id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' }] }));
    const models = await discoverProviderModels({ provider: 'anthropic', apiKey: 'k', fetchImpl });
    expect(models).toEqual([{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', provider: 'anthropic' }]);
    const init = (fetchImpl.mock.calls[0] as unknown as [string, { headers: Record<string, string> }])[1];
    expect(init.headers['x-api-key']).toBe('k');
    expect(init.headers['anthropic-version']).toBeTruthy();
  });

  it('normalizes Ollama /api/tags and validates the operator URL', async () => {
    const fetchImpl = vi.fn(async () => json({ models: [{ name: 'llama3:8b' }, { name: 'qwen2.5' }] }));
    const models = await discoverProviderModels({
      provider: 'ollama',
      baseUrl: 'https://ollama.example.com',
      fetchImpl,
      dnsLookup: publicDns,
    });
    expect(models.map((m) => m.id)).toEqual(['llama3:8b', 'qwen2.5']);
    expect((fetchImpl.mock.calls[0] as unknown as [string])[0]).toBe('https://ollama.example.com/api/tags');

    const blocked = vi.fn();
    await expect(
      discoverProviderModels({ provider: 'ollama', baseUrl: 'http://169.254.169.254', fetchImpl: blocked as never }),
    ).rejects.toBeInstanceOf(AISsrfError);
    expect(blocked).not.toHaveBeenCalled();
  });

  it('wraps failures without leaking the key', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('boom KEYLEAK');
    });
    const err = await discoverProviderModels({ provider: 'openai', apiKey: 'KEYLEAK', fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(AIProviderDiscoveryError);
    expect(String(err.message)).not.toContain('KEYLEAK');
    await expect(
      discoverProviderModels({ provider: 'openai', apiKey: 'k', fetchImpl: async () => json({}, 401) }),
    ).rejects.toBeInstanceOf(AIProviderDiscoveryError);
  });

  it.skipIf(!process.env.RUN_BENCHMARKS)('discovers in under 500 ms', async () => {
    const fetchImpl = vi.fn(async () => json({ data: [{ id: 'gpt-4o' }] }));
    const start = performance.now();
    await discoverProviderModels({ provider: 'openai', apiKey: 'k', fetchImpl });
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('getActiveAIConfig', () => {
  it('re-reads when settingsVersion changes, across independent callers', async () => {
    const row: Record<string, unknown> = {
      provider: 'openai',
      defaultModel: 'gpt-4o',
      settingsVersion: 1,
      apiKeys: { openai: encryptProviderSecret('key-v1') },
    };
    const shared = fakeDb(row);
    const workerA = { db: shared.db };
    const workerB = { db: shared.db };

    const a1 = await getActiveAIConfig(workerA);
    expect(a1.provider).toBe('openai');
    expect(a1.settingsVersion).toBe(1);
    expect(a1[INTERNAL_AI_SECRETS_SYMBOL].openai).toBe('key-v1');
    expect(Object.keys(a1)).not.toContain('apiKeys');
    expect(JSON.stringify(a1)).not.toContain('key-v1');

    // Same version: served from cache using only the cheap version read.
    shared.findGlobal.mockClear();
    await getActiveAIConfig(workerB);
    expect(shared.findGlobal.mock.calls.every(([args]) => (args as { select?: unknown }).select)).toBe(true);

    // Worker A saves; worker B (fresh call, no coordination) must observe it.
    row.provider = 'anthropic';
    row.defaultModel = 'claude-sonnet-4';
    row.settingsVersion = 2;
    row.apiKeys = { anthropic: encryptProviderSecret('key-v2') };
    const b2 = await getActiveAIConfig(workerB);
    expect(b2.settingsVersion).toBe(2);
    expect(b2.provider).toBe('anthropic');
    expect(b2.defaultModel).toBe('claude-sonnet-4');
    expect(b2[INTERNAL_AI_SECRETS_SYMBOL].anthropic).toBe('key-v2');

    clearActiveAIConfigCache();
    shared.findGlobal.mockClear();
    await getActiveAIConfig(workerA);
    expect(shared.findGlobal.mock.calls.some(([args]) => !(args as { select?: unknown }).select)).toBe(true);
  });

  it('uses an injected findGlobal with raw-read context when no db adapter is given', async () => {
    const findGlobal = vi.fn(async (args: { select?: unknown }) =>
      args.select
        ? { settingsVersion: 3 }
        : { provider: 'gemini', settingsVersion: 3, apiKeys: { gemini: encryptProviderSecret('g') } },
    );
    const cfg = await getActiveAIConfig({ findGlobal } as never);
    expect(cfg[INTERNAL_AI_SECRETS_SYMBOL].gemini).toBe('g');
    expect(findGlobal).toHaveBeenCalledWith(
      expect.objectContaining({ overrideAccess: true, context: { aiSettingsRawRead: true } }),
    );
  });
});
