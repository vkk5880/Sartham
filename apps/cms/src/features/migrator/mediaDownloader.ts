import { lookup as dnsLookupNode } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { Payload } from 'payload';
import { createSsrfGuardedFetch, isBlockedIpAddress } from '@/mastra';

/**
 * SSRF-guarded downloads for the WordPress migrator.
 *
 * All outbound requests go through the hardened `createSsrfGuardedFetch` from `@/mastra` (no second SSRF
 * engine). This module adds a pre-flight URL check (`assertSafeMigratorUrl`), a per-hop redirect loop with a
 * hop limit, a timeout, and a byte cap enforced while the body streams.
 *
 * Socket pinning: without an egress proxy the guard validates ALL resolved addresses of every hop but does not
 * pin the TCP connection to them. Deployments that need connect-time rebinding immunity must set
 * `GO_GATEWAY_EGRESS_PROXY_URL` (or `GATEWAY_EGRESS_PROXY_URL`), which routes validated requests through the
 * Go egress proxy.
 */

export const MAX_MEDIA_DOWNLOAD_CONCURRENCY = 5;
export const DEFAULT_MAX_MEDIA_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MIGRATOR_FETCH_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 3;
const MAX_WARNING_URL_CHARS = 120;
const REDIRECT_STATUS_HEADER = 'x-sartham-migrator-redirect-status';
const REDIRECT_LOCATION_HEADER = 'x-sartham-migrator-redirect-location';

export type MigratorDnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family?: number }>>;

export interface AssertSafeMigratorUrlOptions {
  dnsLookup?: MigratorDnsLookupFn;
}

export interface SafeMigratorFetchOptions extends AssertSafeMigratorUrlOptions {
  /** Transport (tests). Every hop is still validated by `assertSafeMigratorUrl` first. */
  ssrfFetch?: typeof fetch;
  egressProxyUrl?: string;
  timeoutMs?: number;
  maxBytes?: number;
}

export class MigratorSsrfError extends Error {
  readonly status = 403;
  readonly code = 'SSRF_BLOCKED';
  constructor(message = 'Outbound request blocked.') {
    super(message);
    this.name = 'MigratorSsrfError';
  }
}

export type MigratorFetchErrorCode = 'TIMEOUT' | 'TOO_LARGE' | 'NETWORK';

/** Non-SSRF transport failure (timeout, oversize body, connection error). Messages never carry URLs or bodies. */
export class MigratorFetchError extends Error {
  readonly code: MigratorFetchErrorCode;
  constructor(code: MigratorFetchErrorCode, message: string) {
    super(message);
    this.name = 'MigratorFetchError';
    this.code = code;
  }
}

const BLOCKED_HOSTNAMES = new Set(['metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal']);
const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa'];

export function isBlockedMigratorIp(address: string): boolean {
  return isBlockedIpAddress(address);
}

function isBlockedHostname(host: string): boolean {
  if (host === 'localhost' || host === '0.0.0.0') return true;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function normalizeAddresses(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') out.push(item);
    else if (item && typeof item === 'object' && typeof (item as { address?: unknown }).address === 'string') {
      out.push((item as { address: string }).address);
    }
  }
  return out;
}

/** Validates scheme, credentials, hostname and ALL resolved addresses. Fails closed with `MigratorSsrfError`. */
export async function assertSafeMigratorUrl(rawUrl: string, options: AssertSafeMigratorUrlOptions = {}): Promise<URL> {
  let url: URL;
  try {
    url = new URL(String(rawUrl));
  } catch {
    throw new MigratorSsrfError('Blocked outbound request: invalid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new MigratorSsrfError('Blocked outbound request: only http and https are allowed.');
  }
  if (url.username !== '' || url.password !== '') {
    throw new MigratorSsrfError('Blocked outbound request: credentials in the URL are not allowed.');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === '') throw new MigratorSsrfError('Blocked outbound request: empty host.');
  if (isIP(host) !== 0) {
    if (isBlockedMigratorIp(host)) throw new MigratorSsrfError('Blocked outbound request: private address.');
    return url;
  }
  if (isBlockedHostname(host)) throw new MigratorSsrfError('Blocked outbound request: host is not allowed.');
  let addresses: string[];
  try {
    const raw = options.dnsLookup
      ? await (options.dnsLookup as unknown as (hostname: string) => Promise<unknown>)(host)
      : await dnsLookupNode(host, { all: true, verbatim: true });
    addresses = normalizeAddresses(raw);
  } catch {
    throw new MigratorSsrfError('Blocked outbound request: host could not be resolved.');
  }
  if (addresses.length === 0) throw new MigratorSsrfError('Blocked outbound request: host has no addresses.');
  // Rebinding guard: one private answer rejects the whole host.
  for (const address of addresses) {
    if (isBlockedMigratorIp(address)) throw new MigratorSsrfError('Blocked outbound request: host resolves to a private address.');
  }
  return url;
}

export interface SafeFetchResponse {
  url: string;
  status: number;
  ok: boolean;
  headers: Headers;
  contentType: string | null;
  contentLength: number | null;
  /** Reads the whole body, aborting with `MigratorFetchError('TOO_LARGE')` once `maxBytes` is exceeded. */
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  /** Releases the connection without reading the body. */
  discard(): Promise<void>;
}

function resolveEgressProxyUrl(explicit: string | undefined): string | undefined {
  const value = (explicit ?? process.env.GO_GATEWAY_EGRESS_PROXY_URL ?? process.env.GATEWAY_EGRESS_PROXY_URL ?? '').trim();
  return value === '' ? undefined : value;
}

function isAbortLike(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
}

/** Real transport wrapper: turns 3xx answers into a marker 200 so the hop loop below re-validates each target. */
function createRedirectCapturingFetch(): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const response = await globalThis.fetch(input, init);
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && response.status !== 304 && location) {
      await response.body?.cancel().catch(() => undefined);
      return new Response(null, {
        status: 200,
        headers: { [REDIRECT_STATUS_HEADER]: String(response.status), [REDIRECT_LOCATION_HEADER]: location },
      });
    }
    return response;
  }) as typeof fetch;
}

function wrapResponse(response: Response, finalUrl: string, maxBytes: number, controller: AbortController): SafeFetchResponse {
  const lengthRaw = response.headers.get('content-length');
  const parsedLength = lengthRaw !== null && /^\d+$/.test(lengthRaw.trim()) ? Number(lengthRaw.trim()) : null;
  let consumed = false;
  const read = async (): Promise<Buffer> => {
    if (consumed) throw new MigratorFetchError('NETWORK', 'Response body was already read.');
    consumed = true;
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          controller.abort();
          await reader.cancel().catch(() => undefined);
          throw new MigratorFetchError('TOO_LARGE', `Response exceeded ${maxBytes} bytes.`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (error) {
      if (error instanceof MigratorFetchError) throw error;
      if (isAbortLike(error)) throw new MigratorFetchError('TIMEOUT', 'Request timed out.');
      throw new MigratorFetchError('NETWORK', 'Failed to read the response body.');
    }
    return Buffer.concat(chunks, total);
  };
  return {
    url: finalUrl,
    status: response.status,
    ok: response.status >= 200 && response.status < 300,
    headers: response.headers,
    contentType: response.headers.get('content-type'),
    contentLength: parsedLength,
    async arrayBuffer() {
      const buf = await read();
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    },
    async text() {
      return (await read()).toString('utf8');
    },
    async discard() {
      consumed = true;
      await response.body?.cancel().catch(() => undefined);
    },
  };
}

/**
 * Bounded GET: at most 3 redirect hops (each re-validated before the request), timeout, byte cap while
 * streaming, no cookies/credentials/Authorization.
 */
export async function safeMigratorFetch(rawUrl: string, options: SafeMigratorFetchOptions = {}): Promise<SafeFetchResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIGRATOR_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MEDIA_BYTES;
  const transport: typeof fetch =
    options.ssrfFetch ??
    createSsrfGuardedFetch({
      fetchImpl: createRedirectCapturingFetch(),
      dnsLookup: options.dnsLookup,
      egressProxyUrl: resolveEgressProxyUrl(options.egressProxyUrl),
      maxRedirects: 0,
    });
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);

  let current = rawUrl;
  for (let hop = 0; ; hop += 1) {
    const target = await assertSafeMigratorUrl(current, { dnsLookup: options.dnsLookup });
    let response: Response;
    try {
      response = await transport(target.href, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        headers: { accept: '*/*', 'user-agent': 'SarthamMigrator/1.0' },
        signal,
      });
    } catch (error) {
      if (error instanceof MigratorSsrfError) throw error;
      if ((error as { name?: string } | null)?.name === 'AISsrfError') {
        throw new MigratorSsrfError('Blocked outbound request by the egress guard.');
      }
      if (isAbortLike(error) || signal.aborted) throw new MigratorFetchError('TIMEOUT', 'Request timed out.');
      throw new MigratorFetchError('NETWORK', 'Request failed.');
    }

    const markerStatus = response.headers.get(REDIRECT_STATUS_HEADER);
    const location = markerStatus ? response.headers.get(REDIRECT_LOCATION_HEADER) : response.headers.get('location');
    const status = markerStatus ? Number(markerStatus) : response.status;
    if (status >= 300 && status < 400 && status !== 304 && location) {
      await response.body?.cancel().catch(() => undefined);
      if (hop >= MAX_REDIRECT_HOPS) throw new MigratorSsrfError('Blocked outbound request: too many redirects.');
      try {
        current = new URL(location, target).href;
      } catch {
        throw new MigratorSsrfError('Blocked outbound request: invalid redirect location.');
      }
      continue;
    }

    const wrapped = wrapResponse(response, target.href, maxBytes, controller);
    if (wrapped.contentLength !== null && wrapped.contentLength > maxBytes) {
      await wrapped.discard();
      controller.abort();
      throw new MigratorFetchError('TOO_LARGE', `Response exceeded ${maxBytes} bytes.`);
    }
    return wrapped;
  }
}

// ---------------------------------------------------------------------------------------------
// Media batch download
// ---------------------------------------------------------------------------------------------

export interface MediaDownloadTarget {
  url: string;
  alt?: string;
  filename?: string;
}

export interface DownloadedMediaEntry {
  mediaId: string | number;
  filename?: string;
  url?: string;
}

export interface DownloadMigratorMediaBatchInput {
  payload: Payload;
  targets: MediaDownloadTarget[];
  concurrency?: number;
  maxMediaBytes?: number;
  timeoutMs?: number;
  ssrfFetch?: typeof fetch;
  dnsLookup?: MigratorDnsLookupFn;
  egressProxyUrl?: string;
}

export interface MediaDownloadBatchResult {
  downloadedByUrl: Map<string, DownloadedMediaEntry>;
  warnings: string[];
}

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};
const MIME_BY_EXTENSION: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
};

function describeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.host}${url.pathname}`.slice(0, MAX_WARNING_URL_CHARS);
  } catch {
    return 'invalid-url';
  }
}

function sanitizeFilename(name: string): string {
  const base = name.split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? '';
  const cleaned = base
    .replace(/\0/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[._]+/, '')
    .slice(0, 120);
  return cleaned === '' ? 'media' : cleaned;
}

function urlBasename(raw: string): string {
  try {
    const last = new URL(raw).pathname.split('/').filter(Boolean).pop() ?? '';
    return decodeURIComponent(last);
  } catch {
    return '';
  }
}

function warningReason(error: unknown): string {
  if (error instanceof MigratorSsrfError) return `media blocked (${error.code})`;
  if (error instanceof MigratorFetchError) return `media download failed (${error.code})`;
  return 'media import failed';
}

/** Zero-dependency FIFO mutex built from a promise chain. */
function createSerializer() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

export async function downloadMigratorMediaBatch(input: DownloadMigratorMediaBatchInput): Promise<MediaDownloadBatchResult> {
  const downloadedByUrl = new Map<string, DownloadedMediaEntry>();
  const warnings: string[] = [];
  const requested = Number.isFinite(input.concurrency) ? Math.floor(input.concurrency as number) : MAX_MEDIA_DOWNLOAD_CONCURRENCY;
  const concurrency = Math.min(MAX_MEDIA_DOWNLOAD_CONCURRENCY, Math.max(1, requested));
  const maxBytes = input.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;

  const unique = new Map<string, MediaDownloadTarget>();
  for (const target of input.targets) {
    if (typeof target?.url === 'string' && !unique.has(target.url)) unique.set(target.url, target);
  }
  const queue = [...unique.values()];
  const serialize = createSerializer();

  const processTarget = async (target: MediaDownloadTarget): Promise<void> => {
    const label = describeUrl(target.url);
    try {
      const response = await safeMigratorFetch(target.url, {
        ssrfFetch: input.ssrfFetch,
        dnsLookup: input.dnsLookup,
        egressProxyUrl: input.egressProxyUrl,
        timeoutMs: input.timeoutMs,
        maxBytes,
      });
      if (!response.ok) {
        await response.discard();
        warnings.push(`media download failed (HTTP ${response.status}): ${label}`);
        return;
      }
      const headerMime = (response.contentType ?? '').split(';')[0]!.trim().toLowerCase();
      if (headerMime !== '' && !headerMime.startsWith('image/') && headerMime !== 'application/octet-stream') {
        await response.discard();
        warnings.push(`media skipped (unsupported content type): ${label}`);
        return;
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0) {
        warnings.push(`media download failed (empty body): ${label}`);
        return;
      }
      let name = sanitizeFilename(target.filename ?? urlBasename(target.url));
      const dot = name.lastIndexOf('.');
      const extension = dot > 0 ? name.slice(dot + 1) : '';
      let mimetype = EXTENSION_BY_MIME[headerMime] ? headerMime : (MIME_BY_EXTENSION[extension] ?? '');
      if (mimetype === '') mimetype = 'application/octet-stream';
      if (extension === '' && EXTENSION_BY_MIME[mimetype]) name = `${name}.${EXTENSION_BY_MIME[mimetype]}`;
      const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
      const alt = (target.alt ?? '').trim() !== '' ? (target.alt as string).trim() : stem;

      const doc = await serialize(() =>
        input.payload.create({
          collection: 'media',
          data: { alt },
          file: { data: bytes, mimetype, name, size: bytes.length },
          overrideAccess: true,
          context: { disableRevalidate: true },
        } as never),
      );
      const created = doc as unknown as { id: string | number; filename?: string; url?: string };
      downloadedByUrl.set(target.url, {
        mediaId: created.id,
        ...(created.filename ? { filename: created.filename } : {}),
        ...(created.url ? { url: created.url } : {}),
      });
    } catch (error) {
      warnings.push(`${warningReason(error)}: ${label}`);
    }
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < queue.length) {
      const target = queue[next++]!;
      await processTarget(target);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  return { downloadedByUrl, warnings };
}
