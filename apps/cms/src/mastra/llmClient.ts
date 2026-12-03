import { createSsrfGuardedFetch } from '@/mastra';
import { AISsrfError, INTERNAL_AI_SECRETS_SYMBOL, type ActiveAIConfig, type AIProviderId } from '@/lib/ai/providers';

export const DEFAULT_MASTRA_LLM_TIMEOUT_MS = 20_000;

const DEFAULT_MODELS: Record<AIProviderId, string> = {
  gemini: 'gemini-2.0-flash',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
  ollama: 'llama3.1',
};
const JSON_SUFFIX = '\n\nRespond with a single valid JSON object and nothing else.';
const MAX_RESPONSE_CHARS = 1_000_000;

export interface InvokeMastraLlmOptions {
  aiConfig?: ActiveAIConfig | null;
  systemPrompt: string;
  userPrompt: string;
  ssrfFetch?: typeof fetch;
  timeoutMs?: number;
}

export interface MastraLlmResult {
  /** Raw model text. Empty when offline. */
  text: string;
  /** Parsed JSON object, or `null` when offline or the model did not return valid JSON. */
  json: unknown | null;
  /** True when no provider answered. Callers then run their deterministic offline path. */
  offline: boolean;
  /** The provider that answered, or `'offline'`. */
  source: AIProviderId | 'offline';
  model?: string;
  /** Why the result is offline. A short code, never a provider message, never a key. */
  reason?: 'no_config' | 'no_api_key' | 'no_base_url' | 'ssrf_blocked' | 'timeout' | 'http_error' | 'bad_response' | 'network_error';
}

const offline = (reason: NonNullable<MastraLlmResult['reason']>): MastraLlmResult => ({
  text: '',
  json: null,
  offline: true,
  source: 'offline',
  reason,
});

type ConfigView = {
  provider?: unknown;
  model?: unknown;
  defaultModel?: unknown;
  ollamaBaseUrl?: unknown;
  baseUrl?: unknown;
};

/** Reads the decrypted key defensively: `{ apiKeys: { [provider]: key } }` or `{ [provider]: key }`. */
function readApiKey(config: ActiveAIConfig, provider: AIProviderId): string | null {
  const secrets = (config as unknown as Record<symbol, unknown>)[INTERNAL_AI_SECRETS_SYMBOL];
  if (!secrets || typeof secrets !== 'object') return null;
  const bag = secrets as Record<string, unknown>;
  const nested = bag.apiKeys && typeof bag.apiKeys === 'object' ? (bag.apiKeys as Record<string, unknown>) : undefined;
  const value = nested?.[provider] ?? bag[provider];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function stripFences(text: string): string {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  return fenced ? fenced[1]! : text.trim();
}

function parseJson(text: string): unknown | null {
  const cleaned = stripFences(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

interface Prepared {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  extract: (data: unknown) => string | null;
}

const obj = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

function prepare(provider: AIProviderId, model: string, key: string | null, baseUrl: string | null, system: string, user: string): Prepared {
  const systemJson = `${system}${JSON_SUFFIX}`;
  switch (provider) {
    case 'gemini':
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key as string },
        body: {
          systemInstruction: { parts: [{ text: systemJson }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { responseMimeType: 'application/json' },
        },
        extract: (data) => {
          const parts = obj(((obj(data)?.candidates as unknown[] | undefined)?.[0] as Record<string, unknown> | undefined)?.content)?.parts;
          if (!Array.isArray(parts)) return null;
          const text = parts.map((p) => (typeof obj(p)?.text === 'string' ? (obj(p)!.text as string) : '')).join('');
          return text || null;
        },
      };
    case 'openai':
      return {
        url: 'https://api.openai.com/v1/chat/completions',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key as string}` },
        body: {
          model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemJson },
            { role: 'user', content: user },
          ],
        },
        extract: (data) => {
          const content = obj(obj((obj(data)?.choices as unknown[] | undefined)?.[0])?.message)?.content;
          return typeof content === 'string' ? content : null;
        },
      };
    case 'anthropic':
      return {
        url: 'https://api.anthropic.com/v1/messages',
        headers: { 'content-type': 'application/json', 'x-api-key': key as string, 'anthropic-version': '2023-06-01' },
        body: { model, max_tokens: 4096, system: systemJson, messages: [{ role: 'user', content: user }] },
        extract: (data) => {
          const content = obj(data)?.content;
          if (!Array.isArray(content)) return null;
          const text = content.map((c) => (typeof obj(c)?.text === 'string' ? (obj(c)!.text as string) : '')).join('');
          return text || null;
        },
      };
    case 'ollama':
      return {
        url: `${(baseUrl as string).replace(/\/+$/, '')}/api/chat`,
        headers: { 'content-type': 'application/json' },
        body: {
          model,
          stream: false,
          format: 'json',
          messages: [
            { role: 'system', content: systemJson },
            { role: 'user', content: user },
          ],
        },
        extract: (data) => {
          const content = obj(obj(data)?.message)?.content;
          return typeof content === 'string' ? content : null;
        },
      };
  }
}

/**
 * One JSON-mode completion against the configured BYOK provider, through the SSRF-guarded fetch. Degrades to an
 * `offline: true` result when no key (or Ollama URL) is configured, or when the provider is unreachable, rejects
 * the call, times out or answers with something unusable. Never throws for provider failures and never returns or
 * logs a key.
 */
export async function invokeMastraJsonPrompt(options: InvokeMastraLlmOptions): Promise<MastraLlmResult> {
  const config = options.aiConfig;
  if (!config) return offline('no_config');
  const view = config as unknown as ConfigView;
  const provider = view.provider as AIProviderId | undefined;
  if (provider !== 'gemini' && provider !== 'openai' && provider !== 'anthropic' && provider !== 'ollama') return offline('no_config');

  const key = provider === 'ollama' ? null : readApiKey(config, provider);
  if (provider !== 'ollama' && !key) return offline('no_api_key');
  const baseUrlRaw = view.ollamaBaseUrl ?? view.baseUrl;
  const baseUrl = typeof baseUrlRaw === 'string' && baseUrlRaw.trim() !== '' ? baseUrlRaw.trim() : null;
  if (provider === 'ollama' && !baseUrl) return offline('no_base_url');

  const configured = view.model ?? view.defaultModel;
  const model = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : DEFAULT_MODELS[provider];

  const allowLoopback = provider === 'ollama' && process.env.AI_ALLOW_LOCAL_OLLAMA === 'true' && process.env.NODE_ENV !== 'production';
  const ssrfFetch = options.ssrfFetch ?? createSsrfGuardedFetch({ allowLoopback });
  const timeoutMs = options.timeoutMs ?? DEFAULT_MASTRA_LLM_TIMEOUT_MS;
  const prepared = prepare(provider, model, key, baseUrl, options.systemPrompt, options.userPrompt);

  try {
    const response = await ssrfFetch(prepared.url, {
      method: 'POST',
      headers: prepared.headers,
      body: JSON.stringify(prepared.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return offline('http_error');
    const raw = await response.text();
    if (raw.length > MAX_RESPONSE_CHARS) return offline('bad_response');
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return offline('bad_response');
    }
    const text = prepared.extract(data);
    if (text === null) return offline('bad_response');
    const json = parseJson(text);
    if (json === null) return offline('bad_response');
    return { text, json, offline: false, source: provider, model };
  } catch (error) {
    if (error instanceof AISsrfError) return offline('ssrf_blocked');
    const name = error instanceof Error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return offline('timeout');
    return offline('network_error');
  }
}
