import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST } from '@/app/api/forms/submit/route';
import { resetFormEmailSender, registerFormEmailSender } from '@/features/forms/emailNotifier';
import { resetFormRateLimit, computeSubmissionDigest, sanitizeConfirmationRedirectUrl } from '@/features/forms/submissions';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const env = process.env as Record<string, string | undefined>;
const ORIGIN = 'https://acme.test';

let h: PayloadHarness;
let form: any;
let editor: any;

const call = (body: unknown, headers: Record<string, string> = {}, raw?: string) =>
  POST(
    new Request(`${ORIGIN}/api/forms/submit`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
      body: raw ?? JSON.stringify(body),
    }),
  );

const counts = async () => ({
  submissions: (await h.payload.count({ collection: 'form-submissions', overrideAccess: true })).totalDocs,
  jobs: (await h.payload.count({ collection: 'jobs', where: { type: { equals: 'email' } }, overrideAccess: true })).totalDocs,
});

let rid = 0;
const payloadFor = (data: Record<string, unknown>, requestId = `req-${Date.now()}-${++rid}-aaaa`) => ({ formId: form.id, requestId, data });

beforeAll(async () => {
  env.NEXT_PUBLIC_SERVER_URL = ORIGIN;
  h = await bootPayload('cms-forms-submit-');
  editor = await createUser(h.payload, ['editor']);
  form = await h.payload.create({
    collection: 'forms',
    user: editor,
    overrideAccess: false,
    data: {
      title: 'Contact',
      fields: [
        { blockType: 'text', name: 'name', label: 'Name', required: true },
        { blockType: 'email', name: 'email', label: 'Email', required: true },
        { blockType: 'textarea', name: 'note', label: 'Note' },
      ],
      confirmationType: 'message',
      confirmationMessage: { root: { type: 'root', version: 1, children: [{ type: 'paragraph', version: 1, children: [{ type: 'text', version: 1, text: 'Thanks!' }] }] } },
      emails: [{ emailTo: 'owner@example.com', subject: 'New: {{name}}', emailFrom: 'site@example.com' }],
    },
  });
}, 120_000);
afterAll(async () => {
  delete env.NEXT_PUBLIC_SERVER_URL;
  await h?.cleanup();
});
beforeEach(() => resetFormRateLimit());
afterEach(() => {
  setQuiescing(false);
  resetFormEmailSender();
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
});

describe('request guards', () => {
  it('415 for text/plain', async () => {
    expect((await call({}, { 'content-type': 'text/plain' })).status).toBe(415);
  });
  it('413 over 64 KB before parsing', async () => {
    const res = await call(null, {}, 'x'.repeat(70_000));
    expect(res.status).toBe(413);
  });
  it('400 for malformed JSON, prototype keys and oversize fields', async () => {
    expect((await call(null, {}, '{nope')).status).toBe(400);
    expect((await call(null, {}, '{"formId":1,"requestId":"abcdefgh1","data":{"__proto__":{"x":1}}}')).status).toBe(400);
    expect((await call(null, {}, '{"formId":1,"requestId":"abcdefgh1","data":{"constructor":"x"}}')).status).toBe(400);
    expect((await call(payloadFor({ name: 'x'.repeat(10_001), email: 'a@b.co' }))).status).toBe(400);
    expect((await call(payloadFor({ ['k'.repeat(129)]: 'v' }))).status).toBe(400);
    expect((await call(payloadFor({ name: 'a', email: 'a@b.co', many: Array.from({ length: 51 }, () => 'x') }))).status).toBe(400);
  });
  it('403 for a cross-site origin', async () => {
    expect((await call(payloadFor({ name: 'a', email: 'a@b.co' }), { origin: 'https://evil.test' })).status).toBe(403);
    expect((await call(payloadFor({ name: 'a', email: 'a@b.co' }), { origin: ORIGIN, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
  });
  it('429 with Retry-After', async () => {
    let last: Response | undefined;
    for (let i = 0; i < 25; i += 1) last = await call({ formId: 1 });
    expect(last!.status).toBe(429);
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
  });
  it('503 with retryable and zero writes while quiescing or on a non-primary SQLite worker', async () => {
    const before = await counts();
    setQuiescing(true);
    const res = await call(payloadFor({ name: 'a', email: 'a@b.co' }));
    expect(res.status).toBe(503);
    expect((await res.json()).retryable).toBe(true);
    setQuiescing(false);
    env.WORKER_INDEX = '1';
    env.WORKER_TOTAL = '2';
    const second = await call(payloadFor({ name: 'a', email: 'a@b.co' }));
    expect(second.status).toBe(503);
    expect(await counts()).toEqual(before);
  });
  it('every response is private, no-store', async () => {
    expect((await call({}, { 'content-type': 'text/plain' })).headers.get('cache-control')).toBe('private, no-store');
  });
});

describe('honeypot', () => {
  it('returns 200 success with zero submissions and zero jobs, even for non-string values and no requestId', async () => {
    const before = await counts();
    for (const body of [
      { formId: form.id, requestId: 'honeypot-0001', data: { name: 'a', email: 'a@b.co', _hp_website: 'http://spam.test' } },
      { formId: form.id, data: { _hp_company: 123 } },
      { _hp_website: true },
    ]) {
      const res = await call(body);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
    }
    expect(await counts()).toEqual(before);
  });
});

describe('submissions and idempotency', () => {
  it('stores once, replays the same id, and 409s on changed data', async () => {
    const before = await counts();
    const body = payloadFor({ name: 'Ada', email: 'ada@example.com', note: 'hello' }, 'idem-0000001');
    const first = await call(body);
    expect(first.status).toBe(200);
    const a = await first.json();
    expect(a.success).toBe(true);
    expect(a.message).toBe('Thanks!');
    const replay = await (await call(body)).json();
    expect(replay.submissionId).toBe(a.submissionId);
    const after = await counts();
    expect(after.submissions - before.submissions).toBe(1);
    expect(after.jobs - before.jobs).toBe(1);
    const changed = await call(payloadFor({ name: 'Ada', email: 'ada@example.com', note: 'different' }, 'idem-0000001'));
    expect(changed.status).toBe(409);
    const row = await h.payload.findByID({ collection: 'form-submissions', id: a.submissionId, overrideAccess: true });
    expect(row.submissionData.find((d: any) => d.field === 'note').value).toBe('hello');
    expect(row.payloadDigest).toBe(computeSubmissionDigest(form.id, { name: 'Ada', email: 'ada@example.com', note: 'hello' }));
  });

  it('concurrent identical requests produce one row and one job', async () => {
    const before = await counts();
    const body = payloadFor({ name: 'Race', email: 'race@example.com' }, 'race-0000001');
    const results = await Promise.all([call(body), call(body), call(body)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    const ids = new Set((await Promise.all(results.map((r) => r.json()))).map((j) => j.submissionId));
    expect(ids.size).toBe(1);
    const after = await counts();
    expect(after.submissions - before.submissions).toBe(1);
    expect(after.jobs - before.jobs).toBe(1);
  });

  it('400 with field errors for invalid data, 404 for an unknown form', async () => {
    const bad = await call(payloadFor({ name: '', email: 'not-an-email' }));
    expect(bad.status).toBe(400);
    const json = await bad.json();
    expect(Object.keys(json.errors)).toEqual(expect.arrayContaining(['name', 'email']));
    expect((await call({ formId: 999999, requestId: 'missing-form-1', data: {} })).status).toBe(404);
  });

  it('stores markup unescaped, escapes it in the job html, and answers in under 50 ms', async () => {
    const data = { name: "O'Reilly & Co", email: 'o@example.com', note: '<script>alert(1)</script>' };
    // Best of three, so a busy shared test runner does not mask the steady-state latency.
    let best = Infinity;
    for (let i = 0; i < 3; i += 1) {
      const started = performance.now();
      await call(payloadFor(data));
      best = Math.min(best, performance.now() - started);
    }
    expect(best).toBeLessThan(50);
    const res = await call(payloadFor({ ...data, name: "O'Reilly & Co 2" }, 'xss-00000001'));
    const { submissionId } = await res.json();
    const row = await h.payload.findByID({ collection: 'form-submissions', id: submissionId, overrideAccess: true });
    expect(row.submissionData.find((d: any) => d.field === 'note').value).toBe('<script>alert(1)</script>');
    expect(row.submissionData.find((d: any) => d.field === 'name').value).toBe("O'Reilly & Co 2");
    const jobs = (await h.payload.find({ collection: 'jobs', where: { idempotencyKey: { equals: `form:${submissionId}:0` } }, overrideAccess: true })).docs;
    expect(jobs).toHaveLength(1);
    const message = jobs[0].payload.message;
    expect(message.html).not.toContain('<script>');
    expect(message.html).toContain('&lt;script&gt;');
    expect(message.html).toContain('O&#39;Reilly &amp; Co 2');
    expect(message.subject).toBe("New: O'Reilly & Co 2");
    expect(message.to).toBe('owner@example.com');
  });

  it('a failure while queueing mail leaves zero rows and zero jobs', async () => {
    const before = await counts();
    registerFormEmailSender(() => {
      throw new Error('simulated notifier failure');
    });
    const res = await call(payloadFor({ name: 'Fail', email: 'fail@example.com' }, 'tx-fail-00001'));
    expect(res.status).toBe(500);
    expect(await counts()).toEqual(before);
  });
});

describe('redirect sanitizing', () => {
  it('keeps relative and same-origin urls only', () => {
    expect(sanitizeConfirmationRedirectUrl('/thank-you', ORIGIN)).toBe('/thank-you');
    expect(sanitizeConfirmationRedirectUrl('https://acme.test/ok', ORIGIN)).toBe('https://acme.test/ok');
    for (const bad of ['//evil.com', 'https://evil.com/x', '/\\evil.com', 'javascript:alert(1)', 'data:text/html,x', '/a\u0000b']) {
      expect(sanitizeConfirmationRedirectUrl(bad, ORIGIN), bad).toBeUndefined();
    }
  });
});
