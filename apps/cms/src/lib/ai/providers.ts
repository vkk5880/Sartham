import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { lookup as nodeDnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Payload } from 'payload';

export const AI_PROVIDERS = ['gemini', 'openai', 'anthropic', 'ollama'] as const;
export type AIProviderId = (typeof AI_PROVIDERS)[number];

export const MASKED_SECRET_PLACEHOLDER = '***';
export const DEFAULT_AI_MODEL = 'gemini-2.5-flash';
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5000;
/** Decrypted keys are reachable only through this symbol on the object `getActiveAIConfig` returns. */
export const INTERNAL_AI_SECRETS_SYMBOL: unique symbol = Symbol.for('sartham.ai.internalSecrets');

const NON_PRODUCTION_FALLBACK_SECRET = 'sartham-local-dev-payload-secret-not-for-production';
const AI_SETTINGS_SLUG = 'ai-settings';
/** Context flag honoured by the `AISettings` afterRead hook for the server-only raw-read fallback. */
export const AI_SETTINGS_RAW_CONTEXT_KEY = 'aiSettingsRawRead';

const PROVIDER_BASE_URLS = {
  gemini: 'https://generativelanguage.googleapis.com',
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
} as const;

// ---------------------------------------------------------------- errors

export class AICryptoConfigError extends Error {
  constructor(message = 'AI encryption key is not configured.') {
    super(message);
    this.name = 'AICryptoConfigError';
  }
}

export class AISecretDecryptError extends Error {
  constructor(message = 'AI secret could not be decrypted.') {
    super(message);
    this.name = 'AISecretDecryptError';
  }
}

export class AISsrfError extends Error {
  constructor(message = 'Provider endpoint is not allowed.') {
    super(message);
    this.name = 'AISsrfError';
  }
}

export class AIProviderDiscoveryError extends Error {
  readonly provider?: AIProviderId;
  constructor(message: string, provider?: AIProviderId) {
    super(message);
    this.name = 'AIProviderDiscoveryError';
    this.provider = provider;
  }
}

// ---------------------------------------------------------------- types

export interface EncryptedSecretEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  ciphertext: string;
  authTag: string;
}

export interface DiscoveredAIModel {
  id: string;
  label: string;
  provider: AIProviderId;
}

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export interface ValidateProviderEndpointOptions {
  provider?: AIProviderId;
  dnsLookup?: DnsLookupFn;
}

export interface DiscoverProviderModelsInput {
  provider: AIProviderId;
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  timeoutMs?: number;
}

export interface ActiveAIConfig {
  provider: AIProviderId;
  defaultModel: string;
  ollamaBaseUrl?: string;
  settingsVersion: number;
  [INTERNAL_AI_SECRETS_SYMBOL]: Partial<Record<AIProviderId, string>>;
}

// ---------------------------------------------------------------- crypto

export function isValidAIProvider(value: unknown): value is AIProviderId {
  return typeof value === 'string' && (AI_PROVIDERS as readonly string[]).includes(value);
}

function resolveEncryptionSecret(secretOverride?: string): string {
  const explicit = secretOverride?.trim();
  if (explicit) return explicit;
  const aiKey = process.env.AI_ENCRYPTION_KEY?.trim();
  if (aiKey) return aiKey;
  const payloadSecret = process.env.PAYLOAD_SECRET?.trim();
  if (payloadSecret) return payloadSecret;
  if (process.env.NODE_ENV === 'production') {
    throw new AICryptoConfigError('AI_ENCRYPTION_KEY or PAYLOAD_SECRET is required in production.');
  }
  return NON_PRODUCTION_FALLBACK_SECRET;
}

export function deriveAIEncryptionKey(secretOverride?: string): Buffer {
  const secret = resolveEncryptionSecret(secretOverride);
  return Buffer.from(hkdfSync('sha256', secret, 'sartham-ai-settings', 'aes-256-gcm-byok-v1', 32));
}

export function isEncryptedSecretEnvelope(value: unknown): value is EncryptedSecretEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 1 &&
    v.alg === 'aes-256-gcm' &&
    typeof v.iv === 'string' &&
    typeof v.ciphertext === 'string' &&
    typeof v.authTag === 'string'
  );
}

export function parseEncryptedSecretEnvelope(value: unknown): EncryptedSecretEnvelope {
  let candidate: unknown = value;
  if (typeof value === 'string') {
    try {
      candidate = JSON.parse(value);
    } catch {
      throw new AISecretDecryptError('Malformed AI secret envelope.');
    }
  }
  if (!isEncryptedSecretEnvelope(candidate)) {
    throw new AISecretDecryptError('Malformed AI secret envelope.');
  }
  const { v, alg, iv, ciphertext, authTag } = candidate;
  return { v, alg, iv, ciphertext, authTag };
}

export function encryptProviderSecret(plaintext: string, secretOverride?: string): EncryptedSecretEnvelope {
  const key = deriveAIEncryptionKey(secretOverride);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
  };
}

export function decryptProviderSecret(envelope: EncryptedSecretEnvelope | string, secretOverride?: string): string {
  const parsed = parseEncryptedSecretEnvelope(envelope);
  const key = deriveAIEncryptionKey(secretOverride);
  try {
    const iv = Buffer.from(parsed.iv, 'base64');
    const authTag = Buffer.from(parsed.authTag, 'base64');
    if (iv.length !== 12 || authTag.length !== 16) throw new Error('bad envelope sizes');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([
      decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new AISecretDecryptError();
  }
}

export const encryptApiKey = encryptProviderSecret;
export const decryptApiKey = decryptProviderSecret;

export function isMaskedProviderSecret(value: unknown): boolean {
  return value === MASKED_SECRET_PLACEHOLDER;
}

export function maskProviderSecret(raw?: string | null): string {
  if (raw === undefined || raw === null || raw === '') return '';
  return MASKED_SECRET_PLACEHOLDER;
}

export const maskApiKey = maskProviderSecret;

// ---------------------------------------------------------------- SSRF

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.azure.com',
  'metadata.tencentyun.com',
  'metadata.platformequinix.com',
]);

function parseIPv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

function isPrivateIPv4(o: number[]): boolean {
  const [a, b] = o as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && o[2] === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function expandIPv6(address: string): number[] | null {
  let addr = address.split('%')[0] ?? '';
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] as number) << 8) | (v4[1] as number);
    const lo = ((v4[2] as number) << 8) | (v4[3] as number);
    addr = `${addr.slice(0, lastColon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return null;
  const groups = halves.length === 1 ? head : [...head, ...Array<string>(missing).fill('0'), ...rest];
  const out = groups.map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

/** True when the literal IP is loopback, private, link-local, unspecified, multicast or IPv4-mapped to one of those. */
export function isPrivateIpAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 4) {
    const o = parseIPv4(bare);
    return o ? isPrivateIPv4(o) : true;
  }
  if (family === 6) {
    const g = expandIPv6(bare);
    if (!g) return true;
    const first = g[0] as number;
    if (g.every((x) => x === 0)) return true; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d)
    if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateIPv4([(g[6] as number) >> 8, (g[6] as number) & 255, (g[7] as number) >> 8, (g[7] as number) & 255]);
    }
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (first === 0x64 && g[1] === 0xff9b) return true; // NAT64
    return false;
  }
  return true; // not an IP literal: fail closed
}

function isLoopbackAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  if (isIP(bare) === 4) return (parseIPv4(bare)?.[0] ?? -1) === 127;
  if (isIP(bare) === 6) {
    const g = expandIPv6(bare);
    return Boolean(g && g.slice(0, 7).every((x) => x === 0) && g[7] === 1);
  }
  return false;
}

function allowLocalOllama(provider: AIProviderId | undefined): boolean {
  return (
    provider === 'ollama' &&
    process.env.AI_ALLOW_LOCAL_OLLAMA === 'true' &&
    process.env.NODE_ENV !== 'production'
  );
}

const defaultDnsLookup: DnsLookupFn = async (hostname) => nodeDnsLookup(hostname, { all: true });

/**
 * Validates an operator-supplied endpoint. Async because every hostname is resolved and ALL answers must be
 * public (DNS rebinding defence). Only the validated URL is returned; callers should fetch exactly that URL.
 */
export async function validateProviderEndpointUrl(
  rawUrl: string,
  options: ValidateProviderEndpointOptions = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new AISsrfError('Provider endpoint is not a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AISsrfError('Provider endpoint must use http or https.');
  }
  if (url.username || url.password) {
    throw new AISsrfError('Provider endpoint must not contain credentials.');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new AISsrfError('Provider endpoint has no host.');
  const local = allowLocalOllama(options.provider);

  if (isIP(host.replace(/^\[|\]$/g, '')) !== 0) {
    // WHATWG URL already normalised numeric, octal and hex IPv4 forms to dotted decimal.
    if (isPrivateIpAddress(host)) {
      if (local && isLoopbackAddress(host)) return url;
      throw new AISsrfError('Provider endpoint resolves to a private address.');
    }
    return url;
  }

  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.internal')) {
    if (local && (host === 'localhost' || host.endsWith('.localhost'))) return url;
    throw new AISsrfError('Provider endpoint host is not allowed.');
  }

  let answers: Array<{ address: string }>;
  try {
    answers = await (options.dnsLookup ?? defaultDnsLookup)(host);
  } catch {
    throw new AISsrfError('Provider endpoint host could not be resolved.');
  }
  if (!answers || answers.length === 0) throw new AISsrfError('Provider endpoint host could not be resolved.');
  for (const { address } of answers) {
    if (isPrivateIpAddress(address) && !(local && isLoopbackAddress(address))) {
      throw new AISsrfError('Provider endpoint resolves to a private address.');
    }
  }
  return url;
}

// ---------------------------------------------------------------- discovery

function compact(models: DiscoveredAIModel[]): DiscoveredAIModel[] {
  const seen = new Map<string, DiscoveredAIModel>();
  for (const m of models) if (m.id && !seen.has(m.id)) seen.set(m.id, m);
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}

function asRecordArray(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? value.filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null)
    : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export async function discoverProviderModels(input: DiscoverProviderModelsInput): Promise<DiscoveredAIModel[]> {
  const { provider } = input;
  if (!isValidAIProvider(provider)) throw new AIProviderDiscoveryError('Unknown AI provider.');
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
  const apiKey = input.apiKey?.trim() ?? '';

  let endpoint: URL;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (provider === 'ollama') {
    const base = await validateProviderEndpointUrl(input.baseUrl ?? '', {
      provider,
      dnsLookup: input.dnsLookup,
    });
    endpoint = new URL('/api/tags', base);
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  } else {
    if (!apiKey) throw new AIProviderDiscoveryError('An API key is required to list models.', provider);
    const base = PROVIDER_BASE_URLS[provider];
    if (provider === 'gemini') {
      endpoint = new URL('/v1beta/models?pageSize=1000', base);
      headers['x-goog-api-key'] = apiKey;
    } else if (provider === 'openai') {
      endpoint = new URL('/v1/models', base);
      headers.authorization = `Bearer ${apiKey}`;
    } else {
      endpoint = new URL('/v1/models?limit=1000', base);
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    }
  }

  let body: unknown;
  try {
    const response = await fetchImpl(endpoint.toString(), {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new AIProviderDiscoveryError(`Provider responded with HTTP ${response.status}.`, provider);
    }
    body = await response.json();
  } catch (error) {
    if (error instanceof AIProviderDiscoveryError) throw error;
    throw new AIProviderDiscoveryError('Provider model discovery failed.', provider);
  }

  const root = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  const out: DiscoveredAIModel[] = [];
  if (provider === 'gemini') {
    for (const m of asRecordArray(root.models)) {
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : null;
      if (methods && !methods.includes('generateContent')) continue;
      const id = str(m.name).replace(/^models\//, '');
      out.push({ id, label: str(m.displayName) || id, provider });
    }
  } else if (provider === 'openai') {
    for (const m of asRecordArray(root.data)) out.push({ id: str(m.id), label: str(m.id), provider });
  } else if (provider === 'anthropic') {
    for (const m of asRecordArray(root.data)) {
      const id = str(m.id);
      out.push({ id, label: str(m.display_name) || id, provider });
    }
  } else {
    for (const m of asRecordArray(root.models)) {
      const id = str(m.name) || str(m.model);
      out.push({ id, label: id, provider });
    }
  }
  return compact(out);
}

// ---------------------------------------------------------------- active config

type RawGlobal = Record<string, unknown>;
type FindGlobalFn = (args: Record<string, unknown>) => Promise<unknown>;
export type ActiveAIConfigSource = Payload | { findGlobal?: Payload['findGlobal'] } | Record<string, unknown>;

let cached: ActiveAIConfig | null = null;

export function clearActiveAIConfigCache(): void {
  cached = null;
}

/**
 * Reads the stored row bypassing the `afterRead` mask. `payload.db.findGlobal` is the database adapter and does
 * not run collection/global hooks, so it returns the raw envelopes. When only a `findGlobal` is injected, the
 * call runs with `overrideAccess` and the `AI_SETTINGS_RAW_CONTEXT_KEY` context flag that the `AISettings`
 * afterRead hook honours.
 */
function resolveRawReader(source: ActiveAIConfigSource): (select?: Record<string, boolean>) => Promise<RawGlobal> {
  const holder = source as {
    db?: { findGlobal?: FindGlobalFn };
    findGlobal?: FindGlobalFn;
  };
  if (typeof holder.db?.findGlobal === 'function') {
    const dbFind = holder.db.findGlobal.bind(holder.db);
    return async (select) =>
      ((await dbFind({ slug: AI_SETTINGS_SLUG, ...(select ? { select } : {}), req: { payload: source } })) ??
        {}) as RawGlobal;
  }
  if (typeof holder.findGlobal === 'function') {
    const find = holder.findGlobal.bind(holder);
    return async (select) =>
      ((await find({
        slug: AI_SETTINGS_SLUG,
        depth: 0,
        overrideAccess: true,
        context: { [AI_SETTINGS_RAW_CONTEXT_KEY]: true },
        ...(select ? { select } : {}),
      })) ?? {}) as RawGlobal;
  }
  throw new AICryptoConfigError('A Payload instance with findGlobal is required to read AI settings.');
}

function toVersion(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function getActiveAIConfig(payload: ActiveAIConfigSource): Promise<ActiveAIConfig> {
  const read = resolveRawReader(payload);
  const head = await read({ settingsVersion: true });
  const version = toVersion(head.settingsVersion);
  if (cached && cached.settingsVersion === version) return cached;

  const row = await read();
  const stored = toVersion(row.settingsVersion);
  const keys: Partial<Record<AIProviderId, string>> = {};
  const apiKeys = (row.apiKeys ?? {}) as Record<string, unknown>;
  for (const p of AI_PROVIDERS) {
    const envelope = apiKeys[p];
    if (envelope === null || envelope === undefined || envelope === '') continue;
    keys[p] = decryptProviderSecret(envelope as EncryptedSecretEnvelope | string);
  }
  const config = {
    provider: isValidAIProvider(row.provider) ? row.provider : 'gemini',
    defaultModel: str(row.defaultModel) || DEFAULT_AI_MODEL,
    ...(str(row.ollamaBaseUrl) ? { ollamaBaseUrl: str(row.ollamaBaseUrl) } : {}),
    settingsVersion: stored,
  } as ActiveAIConfig;
  Object.defineProperty(config, INTERNAL_AI_SECRETS_SYMBOL, {
    value: keys,
    enumerable: false,
    writable: false,
  });
  cached = config;
  return config;
}
