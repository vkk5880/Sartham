import { createHmac, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
import { lookup as dnsLookupCallback } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import {
  newQuickJSWASMModule,
  RELEASE_SYNC,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from 'quickjs-emscripten';

export const SANDBOX_DEFAULT_TIMEOUT_MS = 50;
export const SANDBOX_MAX_HEAP_BYTES = 16 * 1024 * 1024;
const SANDBOX_MIN_HEAP_BYTES = 524_288;
/** Upper wall-clock bound for a call that waits on host I/O (fetch, host calls). */
const SANDBOX_MAX_ASYNC_WAIT_MS = 10_000;
const SSRF_MAX_RESPONSE_BYTES = 1_048_576;
const SSRF_TIMEOUT_MS = 8_000;

export type SandboxErrorCode = 'TIMEOUT' | 'MEMORY_LIMIT' | 'RUNTIME_ERROR' | 'SSRF_BLOCKED' | 'DISPOSED';

export interface SandboxExecResult {
  ok: boolean;
  value?: unknown;
  error?: string;
  code?: SandboxErrorCode;
  cpuMs: number;
  heapBytes: number;
  timedOut: boolean;
  oom: boolean;
}

export type SandboxDnsLookupFn = (hostname: string) => Promise<readonly { address: string; family: number }[]>;

export interface SandboxHostBridge {
  /** Handler for `host.call(name, payload)` inside the isolate. */
  hostCall?: (name: string, payload: unknown) => unknown | Promise<unknown>;
}

export interface SandboxRuntimeOptions {
  timeoutMs?: number;
  maxHeapBytes?: number;
  networkAllowlist?: readonly string[];
  ssrfFetch?: typeof fetch;
  dnsLookup?: SandboxDnsLookupFn;
  hmacSecret?: string;
}

export interface SsrfPinnedFetchOptions {
  networkAllowlist: readonly string[];
  ssrfFetch?: typeof fetch;
  dnsLookup?: SandboxDnsLookupFn;
  maxBytes?: number;
  timeoutMs?: number;
}

export interface SandboxRuntime {
  execute(code: string, input?: unknown, bridgeOverride?: SandboxHostBridge): Promise<SandboxExecResult>;
  warmUp(): Promise<void>;
  dispose(): void;
  readonly isDisposed: boolean;
}

class SsrfBlockedError extends Error {
  readonly code = 'SSRF_BLOCKED' as const;
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}

let sharedModule: Promise<QuickJSWASMModule> | undefined;

export function getSharedQuickJSModule(): Promise<QuickJSWASMModule> {
  sharedModule ??= newQuickJSWASMModule(RELEASE_SYNC);
  return sharedModule;
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// SSRF guard
// ---------------------------------------------------------------------------

function ipv4ToInts(ip: string): number[] | null {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return parts;
}

function isPrivateIpv4(ip: string): boolean {
  const p = ipv4ToInts(ip);
  if (!p) return true;
  const [a, b] = p as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::' || lower === '::1') return true;
  const mapped = lower.match(/^(?:0:0:0:0:0:ffff:|::ffff:)(.+)$/);
  if (mapped?.[1]) {
    const tail = mapped[1];
    if (tail.includes('.')) return isPrivateIpv4(tail);
    const hex = tail.split(':');
    if (hex.length === 2) {
      const hi = parseInt(hex[0] ?? '0', 16);
      const lo = parseInt(hex[1] ?? '0', 16);
      return isPrivateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  if (lower.startsWith('64:ff9b:')) return true; // NAT64
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isPrivateIpv4(address);
  if (family === 6) return isPrivateIpv6(address);
  return true;
}

export function assertSsrfAllowedUrl(rawUrl: string, networkAllowlist: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError('Invalid URL');
  }
  if (url.protocol !== 'https:') throw new SsrfBlockedError('Only https: targets are allowed');
  if (url.username || url.password) throw new SsrfBlockedError('Credentials in URL are not allowed');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new SsrfBlockedError('Missing host');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    throw new SsrfBlockedError('Internal host names are not allowed');
  }
  if (isIP(host) !== 0 && isPrivateAddress(host)) throw new SsrfBlockedError('Private address is not allowed');
  const allowed = networkAllowlist.map((d) => d.toLowerCase());
  if (!allowed.includes(host)) throw new SsrfBlockedError(`Host ${host} is not on the network allowlist`);
  return url;
}

const defaultDnsLookup: SandboxDnsLookupFn = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookupCallback(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });

function headersFromInit(init: RequestInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init?.headers) return out;
  new Headers(init.headers).forEach((v, k) => {
    out[k] = v;
  });
  return out;
}

export async function executeSsrfPinnedFetch(
  rawUrl: string,
  init: RequestInit | undefined,
  options: SsrfPinnedFetchOptions,
): Promise<Response> {
  const url = assertSsrfAllowedUrl(rawUrl, options.networkAllowlist);
  const lookup = options.dnsLookup ?? defaultDnsLookup;
  const addresses = isIP(url.hostname) !== 0 ? [{ address: url.hostname, family: isIP(url.hostname) }] : await lookup(url.hostname);
  if (addresses.length === 0) throw new SsrfBlockedError('Host did not resolve');
  if (addresses.some((a) => isPrivateAddress(a.address))) {
    throw new SsrfBlockedError('Host resolves to a private address');
  }
  const pinned = addresses[0]!;

  if (options.ssrfFetch) {
    const res = await options.ssrfFetch(url.toString(), { ...init, redirect: 'error' });
    return res;
  }

  const maxBytes = options.maxBytes ?? SSRF_MAX_RESPONSE_BYTES;
  const method = (init?.method ?? 'GET').toUpperCase();
  const body = typeof init?.body === 'string' ? init.body : undefined;
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: 'https:',
        host: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method,
        headers: headersFromInit(init),
        servername: url.hostname,
        timeout: options.timeoutMs ?? SSRF_TIMEOUT_MS,
        // Pin the socket to the address that was validated above (defeats DNS rebinding).
        lookup: (_host, _opts, cb) => {
          (cb as (err: Error | null, address: string, family: number) => void)(null, pinned.address, pinned.family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new SsrfBlockedError('Redirects are not allowed'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new SsrfBlockedError('Response too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(', '));
          }
          resolve(new Response(status === 204 || status === 304 ? null : Buffer.concat(chunks), { status, headers }));
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Upstream timeout')));
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Host helpers
// ---------------------------------------------------------------------------

const GUEST_PRELUDE = `
(() => {
  const g = globalThis;
  const hostFetch = g.__hostFetch;
  const hostCall = g.__hostCall;
  const hmac = g.__hmacSha256;
  const tse = g.__timingSafeEqual;
  delete g.__hostFetch;
  delete g.__hostCall;
  delete g.__hmacSha256;
  delete g.__timingSafeEqual;
  g.fetch = async (url, init) => {
    const raw = await hostFetch(String(url), JSON.stringify(init && typeof init === 'object' ? init : {}));
    const r = JSON.parse(raw);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: r.headers,
      text: async () => r.body,
      json: async () => JSON.parse(r.body),
    };
  };
  g.crypto = Object.freeze({
    hmacSha256: (key, msg) => hmac(String(key), String(msg)),
    timingSafeEqual: (a, b) => tse(String(a), String(b)),
  });
  g.host = Object.freeze({
    call: async (name, payload) => {
      const raw = await hostCall(String(name), JSON.stringify(payload === undefined ? null : payload));
      return raw === '' ? undefined : JSON.parse(raw);
    },
  });
})();
`;

function describeError(value: unknown): string {
  if (value && typeof value === 'object') {
    const v = value as { name?: unknown; message?: unknown };
    const name = typeof v.name === 'string' ? v.name : 'Error';
    const message = typeof v.message === 'string' ? v.message : '';
    return message ? `${name}: ${message}` : name;
  }
  return String(value);
}

/** Wall-clock ceiling for the synchronous phase, so a starved or descheduled isolate still ends. */
export const SANDBOX_WALL_CAP_MS = 1_000;

/**
 * CPU milliseconds used by the current thread. The watchdog budget is CPU time, so a busy or
 * descheduled host does not kill a hook that has barely run. Falls back to wall time when the
 * runtime has no per-thread counter.
 */
const threadCpuMs: () => number =
  typeof (process as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage === 'function'
    ? () => {
        const u = (process as unknown as { threadCpuUsage: () => NodeJS.CpuUsage }).threadCpuUsage();
        return (u.user + u.system) / 1000;
      }
    : () => performance.now();

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function createSandboxRuntime(options: SandboxRuntimeOptions = {}): SandboxRuntime {
  const timeoutMs = clamp(options.timeoutMs, 1, SANDBOX_DEFAULT_TIMEOUT_MS, SANDBOX_DEFAULT_TIMEOUT_MS);
  const maxHeapBytes = clamp(options.maxHeapBytes, SANDBOX_MIN_HEAP_BYTES, SANDBOX_MAX_HEAP_BYTES, SANDBOX_MAX_HEAP_BYTES);
  const allowlist = [...(options.networkAllowlist ?? [])];
  let disposed = false;

  const result = (partial: Partial<SandboxExecResult> & { ok: boolean }): SandboxExecResult => ({
    cpuMs: 0,
    heapBytes: 0,
    timedOut: false,
    oom: false,
    ...partial,
  });

  async function execute(code: string, input?: unknown, bridgeOverride?: SandboxHostBridge): Promise<SandboxExecResult> {
    if (disposed) return result({ ok: false, code: 'DISPOSED', error: 'Sandbox runtime is disposed' });
    const module = await getSharedQuickJSModule();
    const runtime: QuickJSRuntime = module.newRuntime();
    let vm: QuickJSContext | undefined;
    const started = performance.now();
    let hostWaitMs = 0;
    let deadline = Date.now() + SANDBOX_WALL_CAP_MS;
    let cpuStart = threadCpuMs();
    let hostCpuMs = 0;
    let timedOut = false;
    let ssrfBlocked: string | undefined;
    const pendingHost = new Set<Promise<void>>();

    try {
      runtime.setMemoryLimit(maxHeapBytes);
      runtime.setMaxStackSize(512 * 1024);
      const baseInterrupt = () => threadCpuMs() - cpuStart - hostCpuMs > timeoutMs || Date.now() > deadline;
      runtime.setInterruptHandler(() => {
        const stop = baseInterrupt();
        if (stop) timedOut = true;
        return stop;
      });
      vm = runtime.newContext();
      const ctx = vm;

      const defer = (work: Promise<string>): QuickJSHandle => {
        const deferred = ctx.newPromise();
        const t0 = performance.now();
        const c0 = threadCpuMs();
        const settled: Promise<void> = work
          .then(
            (text) => {
              if (!ctx.alive) return;
              const h = ctx.newString(text);
              deferred.resolve(h);
              h.dispose();
            },
            (err: unknown) => {
              if (!ctx.alive) return;
              if (err instanceof SsrfBlockedError) ssrfBlocked = err.message;
              const h = ctx.newString(describeError(err));
              deferred.reject(h);
              h.dispose();
            },
          )
          .finally(() => {
            const waited = performance.now() - t0;
            hostWaitMs += waited;
            deadline += waited; // host I/O does not consume the budget
            hostCpuMs += threadCpuMs() - c0; // nor does other host work on this thread while waiting
            pendingHost.delete(settled);
          });
        pendingHost.add(settled);
        return deferred.handle;
      };

      const fetchFn = ctx.newFunction('__hostFetch', (urlHandle, initHandle) => {
        const url = ctx.getString(urlHandle);
        let init: RequestInit | undefined;
        try {
          init = JSON.parse(ctx.getString(initHandle)) as RequestInit;
        } catch {
          init = undefined;
        }
        return defer(
          (async () => {
            const res = await executeSsrfPinnedFetch(url, init, {
              networkAllowlist: allowlist,
              ssrfFetch: options.ssrfFetch,
              dnsLookup: options.dnsLookup,
            });
            const headers: Record<string, string> = {};
            res.headers.forEach((v, k) => {
              headers[k] = v;
            });
            return JSON.stringify({ status: res.status, headers, body: await res.text() });
          })(),
        );
      });
      ctx.setProp(ctx.global, '__hostFetch', fetchFn);
      fetchFn.dispose();

      const callFn = ctx.newFunction('__hostCall', (nameHandle, payloadHandle) => {
        const name = ctx.getString(nameHandle);
        const payload = JSON.parse(ctx.getString(payloadHandle)) as unknown;
        const handler = bridgeOverride?.hostCall;
        return defer(
          (async () => {
            if (!handler) throw new Error('No host bridge is attached');
            const out = await handler(name, payload);
            return out === undefined ? '' : JSON.stringify(out);
          })(),
        );
      });
      ctx.setProp(ctx.global, '__hostCall', callFn);
      callFn.dispose();

      const hmacFn = ctx.newFunction('__hmacSha256', (keyHandle, msgHandle) => {
        const key = ctx.getString(keyHandle);
        const msg = ctx.getString(msgHandle);
        return ctx.newString(createHmac('sha256', key).update(msg).digest('hex'));
      });
      ctx.setProp(ctx.global, '__hmacSha256', hmacFn);
      hmacFn.dispose();

      const tseFn = ctx.newFunction('__timingSafeEqual', (aHandle, bHandle) => {
        const a = Buffer.from(ctx.getString(aHandle));
        const b = Buffer.from(ctx.getString(bHandle));
        return a.length === b.length && nodeTimingSafeEqual(a, b) ? ctx.true : ctx.false;
      });
      ctx.setProp(ctx.global, '__timingSafeEqual', tseFn);
      tseFn.dispose();

      ctx.unwrapResult(ctx.evalCode(GUEST_PRELUDE, 'prelude.js')).dispose();
      const inputLiteral = JSON.stringify(JSON.stringify(input === undefined ? null : input));
      ctx.unwrapResult(ctx.evalCode(`globalThis.input = JSON.parse(${inputLiteral});`, 'input.js')).dispose();

      deadline = Date.now() + SANDBOX_WALL_CAP_MS;
      cpuStart = threadCpuMs();
      hostCpuMs = 0;
      const evaluated = ctx.evalCode(code, 'plugin.js');
      if (evaluated.error) {
        const err = ctx.dump(evaluated.error) as unknown;
        evaluated.error.dispose();
        throw Object.assign(new Error(describeError(err)), { guest: true });
      }

      const asyncStart = Date.now();
      let state = ctx.getPromiseState(evaluated.value);
      while (state.type === 'pending') {
        runtime.executePendingJobs();
        state = ctx.getPromiseState(evaluated.value);
        if (state.type !== 'pending') break;
        if (timedOut) break;
        if (pendingHost.size === 0) {
          // Nothing can settle the promise any more: unresolved-Promise watchdog.
          runtime.executePendingJobs();
          state = ctx.getPromiseState(evaluated.value);
          if (state.type === 'pending') {
            timedOut = true;
          }
          break;
        }
        if (Date.now() - asyncStart > SANDBOX_MAX_ASYNC_WAIT_MS) {
          timedOut = true;
          break;
        }
        await Promise.race([Promise.allSettled([...pendingHost]), tick()]);
      }

      const cpuMs = Math.max(0, performance.now() - started - hostWaitMs);
      const usage = runtime.computeMemoryUsage();
      const heapBytes = (() => {
        try {
          const dumped = ctx.dump(usage) as { memory_used_size?: number };
          return typeof dumped.memory_used_size === 'number' ? dumped.memory_used_size : 0;
        } finally {
          usage.dispose();
        }
      })();

      if (timedOut) {
        evaluated.value.dispose();
        return result({ ok: false, code: 'TIMEOUT', error: 'Execution timed out', cpuMs, heapBytes, timedOut: true });
      }
      if (state.type === 'rejected') {
        const err = ctx.dump(state.error) as unknown;
        state.error.dispose();
        evaluated.value.dispose();
        if (ssrfBlocked) return result({ ok: false, code: 'SSRF_BLOCKED', error: ssrfBlocked, cpuMs, heapBytes });
        return result({ ok: false, code: 'RUNTIME_ERROR', error: describeError(err), cpuMs, heapBytes });
      }
      const fulfilled = state as { type: 'fulfilled'; value: QuickJSHandle; notAPromise?: boolean };
      const value = ctx.dump(fulfilled.value) as unknown;
      if (!fulfilled.notAPromise) fulfilled.value.dispose();
      evaluated.value.dispose();
      return result({ ok: true, value, cpuMs, heapBytes });
    } catch (err) {
      const message = describeError(err);
      const cpuMs = Math.max(0, performance.now() - started - hostWaitMs);
      const oom = /out of memory|memory limit/i.test(message);
      if (timedOut || /interrupted/i.test(message)) {
        return result({ ok: false, code: 'TIMEOUT', error: 'Execution timed out', cpuMs, timedOut: true });
      }
      if (oom) return result({ ok: false, code: 'MEMORY_LIMIT', error: message, cpuMs, oom: true });
      if (ssrfBlocked) return result({ ok: false, code: 'SSRF_BLOCKED', error: ssrfBlocked, cpuMs });
      return result({ ok: false, code: 'RUNTIME_ERROR', error: message, cpuMs });
    } finally {
      // Disposed even on timeout or OOM so native Wasm memory is always released.
      try {
        vm?.dispose();
      } catch {
        // context may already be torn down by the trap
      }
      try {
        runtime.dispose();
      } catch {
        // runtime may already be torn down by the trap
      }
    }
  }

  return {
    execute,
    async warmUp() {
      await getSharedQuickJSModule();
    },
    dispose() {
      disposed = true;
    },
    get isDisposed() {
      return disposed;
    },
  };
}
