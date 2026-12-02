'use client';

import * as React from 'react';

export const MAX_LIVE_SLOT_BATCH_KEYS = 50;
export const MAX_LIVE_SLOT_QUERY_BYTES = 4096;
export const MAX_CONCURRENT_LIVE_SLOT_BATCHES = 4;
export const MAX_LIVE_SLOT_ENCODED_ARGS_LENGTH = 128;
export const MAX_LIVE_SLOT_KEY_LENGTH = 256;

export type LiveSlotFormat = 'text' | 'currency' | 'number';
export type LiveSlotRenderMode = 'edge' | 'client' | 'ssr';
type LiveSlotValue = string | number;

export interface LiveSlotProps {
  collection: string;
  field: string;
  id: string | 'auth';
  mode?: LiveSlotRenderMode;
  customKey?: string;
  customArgs?: string;
  initialValue?: LiveSlotValue;
  ssrValue?: LiveSlotValue;
  format?: LiveSlotFormat;
  className?: string;
}

export interface BuildLiveSlotKeyInput {
  collection: string;
  field: string;
  id: string;
  customKey?: string;
  customArgs?: string;
}

export interface ValidatedLiveSlotWireKey {
  key: string;
  kind: 'standard' | 'custom';
  auth: boolean;
}

const COLLECTION_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const FIELD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const BUILD_CUSTOM_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const WIRE_CUSTOM_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const WIRE_ARGS_RE = /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2}){1,128}$/;
const FORBIDDEN_ARG_ESCAPES_RE = /%(?:2E|2F|5C)/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const CUSTOM_PREFIX = 'custom:';

/** RFC 3986 percent-encoding: unreserved bytes stay, every other UTF-8 byte becomes uppercase %XX. */
export function encodeRfc3986Args(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let out = '';
  for (const byte of bytes) {
    const isUnreserved =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f ||
      byte === 0x7e;
    out += isUnreserved
      ? String.fromCharCode(byte)
      : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** Validates a wire key (standard or custom grammar). Returns null for anything else. */
export function validateLiveSlotWireKey(key: unknown): ValidatedLiveSlotWireKey | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_LIVE_SLOT_KEY_LENGTH) {
    return null;
  }
  const parts = key.split(':');
  if (parts[0] === 'custom') {
    if (parts.length < 2 || parts.length > 3) return null;
    const name = parts[1] ?? '';
    // `custom` is reserved: `custom:custom:*` is never a valid slot name.
    if (!WIRE_CUSTOM_NAME_RE.test(name) || name === 'custom') return null;
    if (parts.length === 3) {
      const args = parts[2] ?? '';
      if (!WIRE_ARGS_RE.test(args)) return null;
      if (args.includes('..') || FORBIDDEN_ARG_ESCAPES_RE.test(args)) return null;
    }
    return { key, kind: 'custom', auth: false };
  }
  if (parts.length !== 3) return null;
  const [collection, field, id] = parts as [string, string, string];
  if (!COLLECTION_RE.test(collection) || !FIELD_RE.test(field) || !ID_RE.test(id)) return null;
  return { key, kind: 'standard', auth: id === 'auth' };
}

/** Builds the canonical slot key, or null (fail closed) when any segment is invalid. */
export function buildLiveSlotKey(input: BuildLiveSlotKeyInput): string | null {
  if (input.customKey !== undefined) {
    let rest = input.customKey;
    if (rest.startsWith(CUSTOM_PREFIX)) rest = rest.slice(CUSTOM_PREFIX.length);
    if (rest.startsWith(CUSTOM_PREFIX)) return null;
    const sep = rest.indexOf(':');
    const name = sep === -1 ? rest : rest.slice(0, sep);
    const suffixArgs = sep === -1 ? undefined : rest.slice(sep + 1);
    if (!BUILD_CUSTOM_NAME_RE.test(name)) return null;
    if (suffixArgs !== undefined && input.customArgs !== undefined) return null;
    const rawArgs = input.customArgs ?? suffixArgs ?? '';
    if (CONTROL_CHARS_RE.test(rawArgs)) return null;
    const encoded = encodeRfc3986Args(rawArgs);
    if (encoded.length > MAX_LIVE_SLOT_ENCODED_ARGS_LENGTH) return null;
    const built = encoded.length > 0 ? `custom:${name}:${encoded}` : `custom:${name}`;
    return validateLiveSlotWireKey(built) ? built : null;
  }
  // `custom` is a reserved prefix, never a collection slug.
  if (input.collection === 'custom') return null;
  const built = `${input.collection}:${input.field}:${input.id}`;
  return validateLiveSlotWireKey(built) ? built : null;
}

// ---------------------------------------------------------------------------
// Client batching state (module scope, in memory only; never persisted).
// ---------------------------------------------------------------------------

type Waiter = (value: LiveSlotValue | undefined) => void;
type Channel = 'public' | 'auth';

interface ChunkJob {
  channel: Channel;
  keys: string[];
  waiters: Map<string, Waiter[]>;
}

let authGeneration = 0;
let initialRoute: string | null = null;
let flushScheduled = false;
let activeRequests = 0;
const pending: Record<Channel, Map<string, Waiter[]>> = {
  public: new Map(),
  auth: new Map(),
};
const jobQueue: ChunkJob[] = [];
const inflight = new Set<AbortController>();

function currentRoute(): string | null {
  if (typeof window === 'undefined') return null;
  return window.location.pathname + window.location.search;
}

function ensureInitialRoute(): void {
  if (initialRoute === null) initialRoute = currentRoute();
}

if (typeof window !== 'undefined') ensureInitialRoute();

function onInitialRoute(): boolean {
  ensureInitialRoute();
  return initialRoute !== null && initialRoute === currentRoute();
}

export function getLiveSlotAuthGeneration(): number {
  return authGeneration;
}

function settle(waiters: Map<string, Waiter[]>, key: string, value: LiveSlotValue | undefined) {
  for (const waiter of waiters.get(key) ?? []) waiter(value);
}

/** Invalidates `:auth` state: bumps the generation, aborts requests and drops queued work. */
export function bumpLiveSlotAuthGeneration(): number {
  authGeneration += 1;
  for (const controller of inflight) controller.abort();
  inflight.clear();
  for (const channel of ['public', 'auth'] as const) {
    for (const waiters of pending[channel].values()) for (const w of waiters) w(undefined);
    pending[channel].clear();
  }
  for (const job of jobQueue.splice(0)) {
    for (const key of job.keys) settle(job.waiters, key, undefined);
  }
  return authGeneration;
}

/** Full lifecycle reset (logout, navigation, tests): invalidates and re-binds the initial route. */
export function resetLiveSlotClientState(): void {
  bumpLiveSlotAuthGeneration();
  initialRoute = currentRoute();
}

function serializeKey(key: string): string {
  return encodeURIComponent(key).replace(/%3A/g, ':');
}

function queryBytes(serializedKeys: string[]): number {
  return 'keys='.length + serializedKeys.join(',').length;
}

function chunkKeys(keys: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentSerialized: string[] = [];
  for (const key of keys) {
    const serialized = serializeKey(key);
    const fits =
      current.length < MAX_LIVE_SLOT_BATCH_KEYS &&
      queryBytes([...currentSerialized, serialized]) <= MAX_LIVE_SLOT_QUERY_BYTES;
    if (!fits && current.length > 0) {
      chunks.push(current);
      current = [];
      currentSerialized = [];
    }
    current.push(key);
    currentSerialized.push(serialized);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function isLiveValue(value: unknown): value is LiveSlotValue {
  return typeof value === 'string' || typeof value === 'number';
}

async function runJob(job: ChunkJob): Promise<void> {
  const generation = authGeneration;
  const controller = new AbortController();
  inflight.add(controller);
  try {
    const endpoint = job.channel === 'auth' ? '/api/live-query' : '/api/live-slots';
    const query = job.keys.map(serializeKey).join(',');
    const init: RequestInit = { signal: controller.signal, headers: { Accept: 'application/json' } };
    if (job.channel === 'auth') init.credentials = 'same-origin';
    const response = await globalThis.fetch(`${endpoint}?keys=${query}`, init);
    if (generation !== authGeneration) {
      for (const key of job.keys) settle(job.waiters, key, undefined);
      return;
    }
    const body: unknown = response.ok ? await response.json() : null;
    if (generation !== authGeneration) {
      for (const key of job.keys) settle(job.waiters, key, undefined);
      return;
    }
    const values =
      body !== null && typeof body === 'object' && 'values' in body
        ? (body as { values: unknown }).values
        : null;
    for (const key of job.keys) {
      const value =
        values !== null && typeof values === 'object' && Object.hasOwn(values, key)
          ? (values as Record<string, unknown>)[key]
          : undefined;
      settle(job.waiters, key, isLiveValue(value) ? value : undefined);
    }
  } catch {
    for (const key of job.keys) settle(job.waiters, key, undefined);
  } finally {
    inflight.delete(controller);
  }
}

function pump(): void {
  while (activeRequests < MAX_CONCURRENT_LIVE_SLOT_BATCHES && jobQueue.length > 0) {
    const job = jobQueue.shift();
    if (!job) break;
    activeRequests += 1;
    void runJob(job).finally(() => {
      activeRequests -= 1;
      pump();
    });
  }
}

function flush(): void {
  flushScheduled = false;
  for (const channel of ['public', 'auth'] as const) {
    const waiters = new Map(pending[channel]);
    pending[channel].clear();
    for (const keys of chunkKeys([...waiters.keys()])) {
      jobQueue.push({ channel, keys, waiters });
    }
  }
  pump();
}

function requestLiveSlot(key: string, channel: Channel): Promise<LiveSlotValue | undefined> {
  return new Promise((resolve) => {
    const list = pending[channel].get(key);
    if (list) list.push(resolve);
    else pending[channel].set(key, [resolve]);
    if (!flushScheduled) {
      flushScheduled = true;
      void Promise.resolve().then(flush);
    }
  });
}

function readInitialSlotValue(key: string): LiveSlotValue | undefined {
  if (typeof document === 'undefined') return undefined;
  const sources: unknown[] = [];
  const script = document.getElementById('__LIVE_SLOTS__');
  if (script?.textContent) {
    try {
      sources.push(JSON.parse(script.textContent));
    } catch {
      // Malformed payload is ignored.
    }
  }
  sources.push((window as unknown as { __LIVE_SLOTS__?: unknown }).__LIVE_SLOTS__);
  for (const source of sources) {
    if (source !== null && typeof source === 'object' && Object.hasOwn(source, key)) {
      const value = (source as Record<string, unknown>)[key];
      if (isLiveValue(value)) return value;
    }
  }
  return undefined;
}

function formatValue(value: LiveSlotValue | undefined, format: LiveSlotFormat): string {
  if (value === undefined) return '';
  if (typeof value === 'number') {
    if (format === 'currency') {
      return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
    }
    if (format === 'number') return new Intl.NumberFormat('en-US').format(value);
  }
  return String(value);
}

interface FetchedState {
  key: string;
  value: LiveSlotValue;
}

export function LiveSlot(props: LiveSlotProps): React.ReactElement {
  const {
    collection,
    field,
    id,
    mode = 'edge',
    customKey,
    customArgs,
    initialValue,
    ssrValue,
    format = 'text',
    className,
  } = props;

  const key = buildLiveSlotKey({ collection, field, id, customKey, customArgs });
  const channel: Channel = id === 'auth' && customKey === undefined ? 'auth' : 'public';
  const [fetched, setFetched] = React.useState<FetchedState | null>(null);

  React.useEffect(() => {
    if (key === null || mode === 'ssr') return undefined;
    let cancelled = false;
    const apply = (value: LiveSlotValue | undefined) => {
      if (!cancelled && value !== undefined) setFetched({ key, value });
    };
    if (mode === 'edge' && onInitialRoute()) {
      const initial = readInitialSlotValue(key);
      if (initial !== undefined) {
        apply(initial);
        return () => {
          cancelled = true;
        };
      }
    }
    void requestLiveSlot(key, channel).then(apply);
    return () => {
      cancelled = true;
    };
  }, [key, mode, channel]);

  if (mode === 'ssr' || key === null) {
    const staticValue = mode === 'ssr' ? (ssrValue ?? initialValue) : initialValue;
    return (
      <span data-live-mode={mode} className={className}>
        {formatValue(staticValue, format)}
      </span>
    );
  }

  const shown = fetched !== null && fetched.key === key ? fetched.value : initialValue;
  const text = formatValue(shown, format);

  if (mode === 'edge') {
    return (
      <>
        <span data-live-slot={key} data-live-mode="edge" className={className}>
          {text}
        </span>
        <script type="text/plain" data-live-slot-token={key}>
          {`{{live:${key}}}`}
        </script>
      </>
    );
  }

  return (
    <span data-live-slot={key} data-live-mode="client" className={className}>
      {text}
    </span>
  );
}
