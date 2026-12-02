import { NextResponse } from 'next/server';
import { INTERNAL_HMAC_HEADERS, readBoundedRequestBody, verifyInternalHmac } from '@/lib/lifecycle/hmac';
import {
  DEFAULT_QUIESCE_TIMEOUT_MS,
  MAX_QUIESCE_TIMEOUT_MS,
  MIN_QUIESCE_TIMEOUT_MS,
  QUIESCE_HMAC_PURPOSE,
  QUIESCE_MAX_BODY_BYTES,
  getActiveWritersCount,
  quiesceAndDrain,
  resolveGracefulShutdownTimeoutMs,
} from '@/lib/lifecycle/quiesce';
import { getWorkerInfo } from '@/lib/worker';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'no-store' } as const;

function respond(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

// ---------------------------------------------------------------------------------------------
// Loopback boundary
// ---------------------------------------------------------------------------------------------

function stripPort(value: string): string {
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value : value.slice(1, end);
  }
  // `host:port` has exactly one colon. A bare IPv6 address has several.
  return /^[^:]+:\d*$/.test(value) ? value.slice(0, value.indexOf(':')) : value;
}

function isLoopbackHost(raw: string): boolean {
  const value = stripPort(raw.trim().replace(/^"|"$/g, '')).toLowerCase();
  if (value === 'localhost') return true;
  if (value === '::1' || value === '0:0:0:0:0:0:0:1') return true;
  const v4 = value.startsWith('::ffff:') ? value.slice('::ffff:'.length) : value;
  const octets = v4.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!octets) return false;
  const parts = octets.slice(1).map(Number);
  return parts.every((part) => part <= 255) && parts[0] === 127;
}

function forwardedValues(header: string): string[] {
  const values: string[] = [];
  for (const element of header.split(',')) {
    for (const pair of element.split(';')) {
      const [key, ...rest] = pair.split('=');
      const name = key?.trim().toLowerCase();
      if (name === 'for' || name === 'host' || name === 'by') values.push(rest.join('=').trim());
    }
  }
  return values;
}

/** Every caller hint must be loopback. A single remote hint rejects the request. */
function isLoopbackCaller(request: Request): boolean {
  const candidates: string[] = [];
  const ip = (request as { ip?: unknown }).ip;
  if (typeof ip === 'string' && ip) candidates.push(ip);
  for (const name of ['host', 'x-forwarded-host', 'x-real-ip', 'x-client-ip', 'cf-connecting-ip', 'true-client-ip']) {
    const value = request.headers.get(name);
    if (value) candidates.push(...value.split(',').map((part) => part.trim()).filter(Boolean));
  }
  const forwardedFor = request.headers.get('x-forwarded-for');
  if (forwardedFor) candidates.push(...forwardedFor.split(',').map((part) => part.trim()).filter(Boolean));
  const forwarded = request.headers.get('forwarded');
  if (forwarded) candidates.push(...forwardedValues(forwarded));
  try {
    candidates.push(new URL(request.url).hostname);
  } catch {
    return false;
  }
  return candidates.every(isLoopbackHost);
}

// ---------------------------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------------------------

type Parsed = { ok: true; timeoutMs: number } | { ok: false; error: string };

function parseTimeout(raw: Buffer): Parsed {
  const fallback = resolveGracefulShutdownTimeoutMs();
  const text = raw.toString('utf8').trim();
  let requested = fallback;
  if (text.length > 0) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: 'Request body must be valid JSON.' };
    }
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      return { ok: false, error: 'Request body must be a JSON object.' };
    }
    const value = (json as Record<string, unknown>).timeoutMs;
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, error: 'timeoutMs must be a finite number.' };
      }
      requested = value;
    }
  }
  const timeoutMs = Math.min(MAX_QUIESCE_TIMEOUT_MS, Math.max(MIN_QUIESCE_TIMEOUT_MS, Math.trunc(requested)));
  return { ok: true, timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_QUIESCE_TIMEOUT_MS };
}

function workerIdentity(): { workerPort: number | null; workerIndex: number | null } {
  try {
    const { port, workerIndex } = getWorkerInfo();
    return { workerPort: port, workerIndex };
  } catch {
    return { workerPort: null, workerIndex: null };
  }
}

// ---------------------------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------------------------

export async function POST(request: Request): Promise<NextResponse> {
  if (!isLoopbackCaller(request)) return respond({ error: 'Forbidden' }, 403);

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedRequestBody(request, QUIESCE_MAX_BODY_BYTES);
  } catch {
    return respond({ error: 'Request body too large' }, 413);
  }

  const url = new URL(request.url);
  const verified = await verifyInternalHmac({
    expectedPurpose: QUIESCE_HMAC_PURPOSE,
    receivedPurpose: request.headers.get(INTERNAL_HMAC_HEADERS.purpose),
    version: request.headers.get(INTERNAL_HMAC_HEADERS.version),
    method: request.method,
    pathAndQuery: `${url.pathname}${url.search}`,
    rawBody,
    signature: request.headers.get(INTERNAL_HMAC_HEADERS.signature),
    timestamp: request.headers.get(INTERNAL_HMAC_HEADERS.timestamp),
    nonce: request.headers.get(INTERNAL_HMAC_HEADERS.nonce),
    maxBodyBytes: QUIESCE_MAX_BODY_BYTES,
  });
  if (!verified.valid) return respond({ error: 'Unauthorized' }, 401);

  const parsed = parseTimeout(rawBody);
  if (!parsed.ok) return respond({ error: parsed.error }, 400);

  const drained = await quiesceAndDrain(parsed.timeoutMs);
  const identity = workerIdentity();
  if (drained) {
    return respond({ drained: true, activeWriters: getActiveWritersCount(), ...identity, uptime: process.uptime() }, 200);
  }
  // The node stays quiescing: a wedged worker must not be re-admitted to traffic.
  return respond(
    {
      drained: false,
      error: `In-flight writers did not finish within ${parsed.timeoutMs} ms.`,
      activeWriters: getActiveWritersCount(),
      ...identity,
    },
    504,
  );
}
