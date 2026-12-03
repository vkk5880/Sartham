import { ServerResponse } from 'node:http';
import { extractInlineScriptHashes } from '@/lib/runtime/importMap';

type ResponseProto = {
  writeHead: (...args: unknown[]) => unknown;
  write: (...args: unknown[]) => unknown;
  end: (...args: unknown[]) => unknown;
};

type BufferState = { buffering: boolean; chunks: Buffer[]; status: number | null; size: number };

/** Responses larger than this are flushed unbuffered (no hashes appended) so memory stays bounded (M2C 2C.7.4). */
export const MAX_BUFFERED_HTML_BYTES = 2 * 1024 * 1024;

const INSTALLED = Symbol.for('sartham.publicHtmlCspHook');

/** The public plane CSP is the only one with `frame-ancestors 'none'` and no nonce. Preview, setup and admin differ. */
export function isPublicPlaneCsp(csp: string): boolean {
  return csp.includes("frame-ancestors 'none'") && !csp.includes("'nonce-");
}

/** Adds hash tokens to the `script-src` directive of a CSP value. Existing tokens are kept and not duplicated. */
export function appendScriptHashesToCsp(csp: string, hashes: readonly string[]): string {
  if (hashes.length === 0) return csp;
  return csp
    .split(';')
    .map((directive) => {
      const trimmed = directive.trim();
      if (!trimmed.startsWith('script-src ')) return directive;
      const existing = new Set(trimmed.split(/\s+/));
      const added = hashes.filter((hash) => !existing.has(hash));
      return added.length > 0 ? `${trimmed} ${added.join(' ')}` : trimmed;
    })
    .join(';');
}

function toBuffer(chunk: unknown, encoding: unknown): Buffer | null {
  if (typeof chunk === 'string') return Buffer.from(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  return null;
}

function headerString(res: ServerResponse, name: string): string {
  const value = res.getHeader(name);
  if (Array.isArray(value)) return value.join(', ');
  return value === undefined ? '' : String(value);
}

function shouldBuffer(res: ServerResponse): boolean {
  if (res.headersSent) return false;
  if (res.statusCode === 204 || res.statusCode === 304) return false;
  if ((res as { req?: { method?: string } }).req?.method === 'HEAD') return false;
  if (!/^text\/html\b/i.test(headerString(res, 'content-type'))) return false;
  if (headerString(res, 'content-encoding') !== '') return false;
  return isPublicPlaneCsp(headerString(res, 'content-security-policy'));
}

/**
 * Next.js emits inline Flight scripts (`self.__next_f.push([...])`) whose bodies depend on the page. The public plane
 * cannot use a nonce, so this hook buffers each public-plane HTML response, hashes every inline script with
 * `extractInlineScriptHashes` and appends the hashes to `script-src` before the headers are sent.
 *
 * Install it once at server start, below any compression layer (see `next.config.ts`, `compress: false`).
 * Returns true when it patched the prototype, false when it was already installed.
 */
export function installPublicHtmlCspResponseHook(target: ResponseProto = ServerResponse.prototype as unknown as ResponseProto): boolean {
  const marked = target as unknown as Record<symbol, boolean>;
  if (marked[INSTALLED]) return false;
  marked[INSTALLED] = true;

  const originalWriteHead = target.writeHead;
  const originalWrite = target.write;
  const originalEnd = target.end;
  const states = new WeakMap<object, BufferState>();

  function stateOf(res: ServerResponse): BufferState {
    let state = states.get(res);
    if (!state) {
      state = { buffering: shouldBuffer(res), chunks: [], status: null, size: 0 };
      states.set(res, state);
    }
    return state;
  }

  /**
   * A `304` has no body to hash, and a browser replaces the stored response's headers with the ones on the
   * `304`. Sending the bare public CSP there would drop the stored Flight hashes and block the page's inline
   * scripts (seen on Chrome's Critical-CH retry with `If-None-Match`). The public CSP is omitted instead, so
   * the stored `200` keeps the CSP that matches its own body.
   */
  function writeNotModified(res: ServerResponse, args: unknown[]): unknown {
    const last = args[args.length - 1];
    if (args.length > 1 && last && typeof last === 'object' && !Array.isArray(last)) {
      for (const [name, value] of Object.entries(last as Record<string, unknown>)) {
        if (value !== undefined) res.setHeader(name, value as string | number | string[]);
      }
      args = args.slice(0, -1);
    }
    if (isPublicPlaneCsp(headerString(res, 'content-security-policy'))) res.removeHeader('content-security-policy');
    return originalWriteHead.apply(res, args);
  }

  function flushUnbuffered(res: ServerResponse, state: BufferState): void {
    state.buffering = false;
    // Fails closed: the CSP header is left untouched, so a hash-based script-src blocks unhashed inline scripts.
    console.warn(`[csp] HTML response over ${MAX_BUFFERED_HTML_BYTES} bytes streamed without inline-script hashes`);
    originalWriteHead.call(res, state.status ?? res.statusCode);
    for (const held of state.chunks) originalWrite.call(res, held);
    state.chunks = [];
  }

  target.writeHead = function writeHead(this: ServerResponse, ...args: unknown[]) {
    if ((typeof args[0] === 'number' ? args[0] : this.statusCode) === 304 && !this.headersSent) {
      return writeNotModified(this, args);
    }
    const state = stateOf(this);
    const last = args[args.length - 1];
    if (!this.headersSent && state.status === null && args.length > 1 && last && typeof last === 'object') {
      if (Array.isArray(last)) {
        state.buffering = false;
      } else {
        // Apply the headers object first so the buffering decision sees the final headers.
        for (const [name, value] of Object.entries(last as Record<string, unknown>)) {
          if (value !== undefined) this.setHeader(name, value as string | number | string[]);
        }
        args = args.slice(0, -1);
        if (typeof args[0] === 'number') this.statusCode = args[0];
        // `writeHead` normally uses its own message. Keep a custom one on the response so every later
        // `originalWriteHead(status)` call (unbuffered here, or after a buffered flush) still sends it.
        if (typeof args[1] === 'string') this.statusMessage = args[1];
        state.buffering = shouldBuffer(this);
        if (!state.buffering) return originalWriteHead.call(this, this.statusCode);
      }
    }
    if (!state.buffering) return originalWriteHead.apply(this, args);
    if (typeof args[0] === 'number') this.statusCode = args[0];
    if (typeof args[1] === 'string') this.statusMessage = args[1];
    state.status = this.statusCode;
    return this;
  };

  target.write = function write(this: ServerResponse, ...args: unknown[]) {
    const state = stateOf(this);
    if (!state.buffering) return originalWrite.apply(this, args);
    const chunk = toBuffer(args[0], args[1]);
    if (chunk === null) {
      state.buffering = false;
      return originalWrite.apply(this, args);
    }
    if (state.size + chunk.length > MAX_BUFFERED_HTML_BYTES) {
      flushUnbuffered(this, state);
      return originalWrite.apply(this, args);
    }
    state.chunks.push(chunk);
    state.size += chunk.length;
    const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  };

  target.end = function end(this: ServerResponse, ...args: unknown[]) {
    const state = stateOf(this);
    if (!state.buffering) return originalEnd.apply(this, args);
    const last = toBuffer(args[0], args[1]);
    if (last && state.size + last.length > MAX_BUFFERED_HTML_BYTES) {
      flushUnbuffered(this, state);
      return originalEnd.apply(this, args);
    }
    if (last) state.chunks.push(last);
    const body = Buffer.concat(state.chunks);
    state.buffering = false;
    const hashes = extractInlineScriptHashes(body.toString('utf8'));
    this.setHeader('content-security-policy', appendScriptHashesToCsp(headerString(this, 'content-security-policy'), hashes));
    this.setHeader('content-length', body.length);
    originalWriteHead.call(this, state.status ?? this.statusCode);
    const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    return originalEnd.call(this, body, ...(callback ? [callback] : []));
  };

  return true;
}
