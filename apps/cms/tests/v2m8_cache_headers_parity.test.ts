import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GET } from '@/app/api/search/route';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';
import * as sqliteMigration from '../migrations/sqlite/20261205_100000_v2_m8_perf_indexes_and_fts';

interface Case {
  name: string;
  request: { method: string; path: string; query: string; headers: Record<string, string> };
  upstream: { status: number; headers: Record<string, string> };
  expect: { cms?: { status: number; cacheControl: string; auth?: 'authorization' | 'cookie' }; gateway: { cacheable: boolean; ttlSeconds?: number } };
}

// The Go side (apps/gateway/internal/gateway/v2m8_api_cache_integration_test.go) replays the same file
// through the real gateway app: upstream.headers there must equal what this route emits.
const cases = (JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/v2m8_cache_headers.json'), 'utf8')) as { cases: Case[] }).cases;
const searchCases = cases.filter((c) => c.expect.cms);

let h: PayloadHarness;
let token = '';

beforeAll(async () => {
  h = await bootPayload('cms-m8-parity-');
  await sqliteMigration.up({ db: h.payload.db.drizzle } as never);
  const user = await createUser(h.payload, ['editor']);
  token = (await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } })).token as string;
}, 120_000);
afterAll(async () => {
  await h?.cleanup();
});

/** The fixture carries placeholder credentials for the gateway. The route needs a real token to see a user. */
function realHeaders(c: Case): Record<string, string> {
  const headers: Record<string, string> = {};
  if (c.expect.cms?.auth === 'authorization') headers.authorization = `JWT ${token}`;
  if (c.expect.cms?.auth === 'cookie') headers.cookie = `payload-token=${token}`;
  return headers;
}

describe('fixture shape', () => {
  it('covers every search case the gateway side relies on', () => {
    expect(searchCases.length).toBeGreaterThanOrEqual(5);
    for (const c of searchCases) expect(c.request.path, c.name).toBe('/api/search');
  });
  it('agrees with itself: the upstream Cache-Control replayed by Go equals the cms expectation', () => {
    for (const c of searchCases) {
      expect(c.upstream.status, c.name).toBe(c.expect.cms!.status);
      expect(c.upstream.headers['Cache-Control'], c.name).toBe(c.expect.cms!.cacheControl);
    }
  });
  it('the gateway only expects caching where the route emits a public header', () => {
    for (const c of searchCases) {
      const publicHeader = c.expect.cms!.cacheControl.startsWith('public');
      expect(c.expect.gateway.cacheable, c.name).toBe(publicHeader);
    }
  });
});

describe('GET /api/search emits the fixture headers', () => {
  it.each(searchCases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const qs = c.request.query ? `?${c.request.query}` : '';
    const res = await GET(new Request(`http://cms.test${c.request.path}${qs}`, { headers: realHeaders(c) }));
    expect(res.status).toBe(c.expect.cms!.status);
    expect(res.headers.get('cache-control')).toBe(c.expect.cms!.cacheControl);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('vary')).not.toBe('*');
    expect(res.headers.get('content-type')).toContain('application/json');
  });
});
