import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.fn(() => Promise.resolve({ status: 'completed', revision: 1 }));
const getSnapshot = vi.fn(() => ({
  status: 'building',
  activeRevision: 7,
  pendingRevision: null,
  latestRevision: 7,
  completedCount: 0,
  coalescedCount: 0,
}));
const getRevisionQueue = vi.fn(() => ({ enqueue, getSnapshot }));
vi.mock('@/lib/deploy/revisionQueue', () => ({ getRevisionQueue: () => getRevisionQueue() }));

import { GET, POST, DEPLOY_REVISION_HMAC_PURPOSE, dynamic } from '@/app/api/internal/deploy/revision/route';
import { resetDefaultNonceStore, signInternalRequest } from '@/lib/lifecycle/hmac';

const PATH = '/api/internal/deploy/revision';
let secret = '';
let saved: string | undefined;
let dataDir = '';

function req(method: 'POST' | 'GET', body: unknown, opts: { secret?: string; timestamp?: number; unsigned?: boolean; purpose?: string } = {}): Request {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (!opts.unsigned) {
    Object.assign(
      headers,
      signInternalRequest({
        purpose: opts.purpose ?? DEPLOY_REVISION_HMAC_PURPOSE,
        method,
        pathAndQuery: PATH,
        rawBody: raw,
        secret: opts.secret ?? secret,
        timestamp: opts.timestamp,
      }).headers,
    );
  }
  return new Request(`http://127.0.0.1:3000${PATH}`, { method, headers, ...(method === 'POST' ? { body: raw } : {}) });
}

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'rr-'));
  process.env.CMS_DATA_DIR = dataDir;
  saved = process.env.INTERNAL_HMAC_SECRET;
  secret = randomBytes(24).toString('hex');
  process.env.INTERNAL_HMAC_SECRET = secret;
  resetDefaultNonceStore();
  enqueue.mockClear();
  getRevisionQueue.mockClear();
});
afterEach(() => {
  delete process.env.CMS_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
  if (saved === undefined) delete process.env.INTERNAL_HMAC_SECRET;
  else process.env.INTERNAL_HMAC_SECRET = saved;
});

describe('POST /api/internal/deploy/revision', () => {
  it('is force-dynamic', () => expect(dynamic).toBe('force-dynamic'));

  it('returns 401 without touching the queue for missing, stale, wrong-secret and wrong-purpose signatures', async () => {
    const stale = Math.floor(Date.now() / 1000) - 3600;
    const cases = [
      req('POST', { revision: 8 }, { unsigned: true }),
      req('POST', { revision: 8 }, { timestamp: stale }),
      req('POST', { revision: 8 }, { secret: randomBytes(24).toString('hex') }),
      req('POST', { revision: 8 }, { purpose: 'quiesce' }),
    ];
    for (const r of cases) expect((await POST(r)).status).toBe(401);
    expect(getRevisionQueue).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('returns 401 when INTERNAL_HMAC_SECRET is unset', async () => {
    const r = req('POST', { revision: 8 });
    delete process.env.INTERNAL_HMAC_SECRET;
    expect((await POST(r)).status).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects a replayed nonce', async () => {
    const first = req('POST', { revision: 8 });
    const replay = first.clone();
    expect((await POST(first)).status).toBe(202);
    expect((await POST(replay)).status).toBe(401);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('returns 202 with the snapshot and enqueues the revision', async () => {
    const res = await POST(req('POST', { revision: 8, sha: 'abcdef1234567' }));
    expect(res.status).toBe(202);
    const json = await res.json();
    expect(json.snapshot.activeRevision).toBe(7);
    expect(json.accepted).toBe(true);
    expect(enqueue).toHaveBeenCalledWith(8, { sha: 'abcdef1234567' });
  });

  it('returns 400 for invalid bodies after authentication', async () => {
    for (const body of [{ revision: 0 }, { revision: 1.5 }, { revision: '8' }, { revision: 8, sha: 'zz' }, { revision: 8, extra: 1 }, {}]) {
      expect((await POST(req('POST', body))).status).toBe(400);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('GET /api/internal/deploy/revision', () => {
  it('requires a valid HMAC', async () => {
    expect((await GET(req('GET', undefined, { unsigned: true }))).status).toBe(401);
    expect(getRevisionQueue).not.toHaveBeenCalled();
  });

  it('returns the snapshot', async () => {
    const res = await GET(req('GET', undefined));
    expect(res.status).toBe(200);
    expect((await res.json()).snapshot.latestRevision).toBe(7);
  });
});
