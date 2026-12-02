import { ServerResponse } from 'node:http';
import { extractInlineScriptHashes } from '@/lib/runtime/importMap';

type ResponseProto = {
  writeHead: (...args: unknown[]) => unknown;
  write: (...args: unknown[]) => unknown;
  end: (...args: unknown[]) => unknown;
};

type BufferState = { buffering: boolean; chunks: Buffer[]; status: number | null };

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
      state = { buffering: shouldBuffer(res), chunks: [], status: null };
      states.set(res, state);
    }
    return state;
  }

  target.writeHead = function writeHead(this: ServerResponse, ...args: unknown[]) {
    const state = stateOf(this);
    // Header objects passed to `writeHead` are not inspected, so those responses pass through untouched.
    if (state.buffering && args.length > 1 && typeof args[args.length - 1] === 'object') state.buffering = false;
    if (!state.buffering) return originalWriteHead.apply(this, args);
    if (typeof args[0] === 'number') this.statusCode = args[0];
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
    state.chunks.push(chunk);
    const callback = args.find((arg) => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  };

  target.end = function end(this: ServerResponse, ...args: unknown[]) {
    const state = stateOf(this);
    if (!state.buffering) return originalEnd.apply(this, args);
    const last = toBuffer(args[0], args[1]);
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
