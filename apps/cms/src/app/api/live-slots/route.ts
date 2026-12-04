import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { recordSsrPoolEvent } from '@/lib/admin/telemetryClient';
import config from '@/payload.config';
import { parseCommerceLiveSlotKey, parseCustomEntryLiveSlotKey, resolveCustomEntryLiveSlots } from '@/lib/schemas/liveSlotResolver';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'no-store' } as const;
const MAX_KEYS = 50;
const MAX_QUERY_BYTES = 4096;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_KEY_LENGTH = 256;

// Wire grammar mirrors `validateLiveSlotWireKey` in the client island (a 'use client' module cannot be
// called from a route handler), and is checked against the same golden fixture in the tests.
const COLLECTION_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const FIELD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const CUSTOM_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const ARGS_RE = /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2}){1,128}$/;
const FORBIDDEN_ARG_ESCAPES_RE = /%(?:2E|2F|5C)/;

/** Positive allowlist of public, published-row reads. Anything not listed is never queried. */
const PUBLIC_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  posts: ['views', 'title'],
  pages: ['title'],
};

interface StandardKey {
  key: string;
  collection: string;
  field: string;
  id: string;
}

type ParsedKey = { kind: 'standard'; value: StandardKey } | { kind: 'custom'; key: string };

function parseKey(key: unknown): ParsedKey | null {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) return null;
  const parts = key.split(':');
  if (parts[0] === 'custom') {
    if (parts.length < 2 || parts.length > 3) return null;
    if (!CUSTOM_NAME_RE.test(parts[1] ?? '') || parts[1] === 'custom') return null;
    if (parts.length === 3) {
      const args = parts[2] ?? '';
      if (!ARGS_RE.test(args) || args.includes('..') || FORBIDDEN_ARG_ESCAPES_RE.test(args)) return null;
    }
    return { kind: 'custom', key };
  }
  if (parts.length !== 3) return null;
  const [collection, field, id] = parts as [string, string, string];
  if (!COLLECTION_RE.test(collection) || !FIELD_RE.test(field) || !ID_RE.test(id)) return null;
  return { kind: 'standard', value: { key, collection, field, id } };
}

function json(status: number, body: unknown): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

function parseKeyList(rawKeys: unknown[]): ParsedKey[] | null {
  if (rawKeys.length < 1 || rawKeys.length > MAX_KEYS) return null;
  const parsed: ParsedKey[] = [];
  for (const raw of rawKeys) {
    const p = parseKey(raw);
    if (!p) return null;
    parsed.push(p);
  }
  return parsed;
}

function toDocId(id: string): string | number {
  return /^\d{1,15}$/.test(id) ? Number(id) : id;
}

async function resolve(parsed: ParsedKey[]): Promise<Record<string, unknown>> {
  const values: Record<string, unknown> = {};
  // Group allowlisted, non-auth standard keys per collection. `:auth`, custom and unknown keys are skipped.
  const byCollection = new Map<string, StandardKey[]>();
  // Keys outside `posts` and `pages` are custom-entry keys, resolved by the V1-M4 four-gate resolver.
  const customEntryKeys: string[] = [];
  for (const p of parsed) {
    if (p.kind === 'custom') {
      // Only the commerce price/stock keys are Node-resolved; every other `custom:` key is Go-edge only.
      if (parseCommerceLiveSlotKey(p.key)) customEntryKeys.push(p.key);
      continue;
    }
    const { collection, field, id } = p.value;
    if (id === 'auth') continue;
    if (!PUBLIC_ALLOWLIST[collection]) {
      if (parseCustomEntryLiveSlotKey(p.value.key)) customEntryKeys.push(p.value.key);
      continue;
    }
    if (!PUBLIC_ALLOWLIST[collection]?.includes(field)) continue;
    const list = byCollection.get(collection) ?? [];
    list.push(p.value);
    byCollection.set(collection, list);
  }
  if (byCollection.size === 0 && customEntryKeys.length === 0) return values;

  const payload = await getPayload({ config });
  if (customEntryKeys.length > 0) {
    try {
      Object.assign(values, await resolveCustomEntryLiveSlots(payload, customEntryKeys));
    } catch {
      // A failing read leaks nothing; the slots are simply omitted.
    }
  }
  for (const [collection, keys] of byCollection) {
    const ids = [...new Set(keys.map((k) => k.id))].map(toDocId);
    const select: Record<string, true> = {};
    for (const k of keys) select[k.field] = true;
    try {
      const result = await payload.find({
        collection: collection as 'posts' | 'pages',
        where: { and: [{ id: { in: ids } }, { _status: { equals: 'published' } }] },
        draft: false,
        overrideAccess: false,
        depth: 0,
        limit: ids.length,
        pagination: false,
        select,
      } as never);
      const docs = new Map<string, Record<string, unknown>>();
      for (const doc of result.docs as unknown as Array<Record<string, unknown>>) {
        docs.set(String(doc.id), doc);
      }
      for (const k of keys) {
        const doc = docs.get(k.id);
        if (!doc || !(k.field in doc)) continue;
        const v = doc[k.field];
        if (v === undefined) continue;
        values[k.key] = v;
      }
    } catch {
      // A failing read leaks nothing; the slot is simply omitted.
    }
  }
  return values;
}

async function handleGet(request: Request): Promise<NextResponse> {
  const url = new URL(request.url);
  const raw = url.searchParams.get('keys');
  if (!raw || new TextEncoder().encode(raw).length > MAX_QUERY_BYTES) return json(400, { error: 'Invalid keys.' });
  const parsed = parseKeyList(raw.split(','));
  if (!parsed) return json(400, { error: 'Invalid keys.' });
  return json(200, { values: await resolve(parsed) });
}

async function handlePost(request: Request): Promise<NextResponse> {
  let text: string;
  try {
    text = await request.text();
  } catch {
    return json(400, { error: 'Invalid body.' });
  }
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return json(413, { error: 'Body too large.' });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json(400, { error: 'Invalid JSON.' });
  }
  const slots = (body as { slots?: unknown } | null)?.slots;
  if (!Array.isArray(slots)) return json(400, { error: 'Invalid slots.' });
  const rawKeys: unknown[] = slots.map((slot) => {
    if (typeof slot === 'string') return slot;
    if (slot && typeof slot === 'object') {
      const { collection, field, id } = slot as Record<string, unknown>;
      if (typeof collection === 'string' && typeof field === 'string' && typeof id === 'string') {
        return `${collection}:${field}:${id}`;
      }
    }
    return null;
  });
  const parsed = parseKeyList(rawKeys);
  if (!parsed) return json(400, { error: 'Invalid slots.' });
  return json(200, { values: await resolve(parsed) });
}

function countKeys(request: Request): number | undefined {
  try {
    const raw = new URL(request.url).searchParams.get('keys');
    return raw ? Math.min(raw.split(',').length, MAX_KEYS) : undefined;
  } catch {
    return undefined;
  }
}

/** Records one NEXT_SSR_POOL event after the status is known. A telemetry failure never alters the response. */
async function withTelemetry(request: Request, route: string, run: () => Promise<NextResponse>): Promise<NextResponse> {
  const started = performance.now();
  let status = 500;
  try {
    const res = await run();
    status = res.status;
    return res;
  } finally {
    try {
      recordSsrPoolEvent({ route, status, ttfbMs: performance.now() - started, liveSlotCount: countKeys(request), request });
    } catch {
      // telemetry must never change the response
    }
  }
}

export function GET(request: Request): Promise<NextResponse> {
  return withTelemetry(request, '/api/live-slots', () => handleGet(request));
}

export function POST(request: Request): Promise<NextResponse> {
  return withTelemetry(request, '/api/live-slots', () => handlePost(request));
}
