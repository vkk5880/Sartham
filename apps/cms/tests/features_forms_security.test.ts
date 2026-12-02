import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HONEYPOT_FIELD_NAMES, HONEYPOT_VISUALLY_HIDDEN_STYLE, isHoneypotTriggered, stripHoneypotFields } from '@/features/forms/honeypot';
import { verifyFormCsrfOrigin } from '@/features/forms/csrf';

describe('honeypot', () => {
  it('exports the two trap names and a hidden style', () => {
    expect([...HONEYPOT_FIELD_NAMES]).toEqual(['_hp_website', '_hp_company']);
    expect(HONEYPOT_VISUALLY_HIDDEN_STYLE.position).toBe('absolute');
  });
  it.each([
    [{ _hp_website: 'https://spam.com' }],
    [{ data: { _hp_company: 'Bot Corp' } }],
    [{ _hp_website: 123 }],
    [{ _hp_website: true }],
    [{ _hp_company: ['x'] }],
    [{ data: { _hp_website: { a: 1 } } }],
  ])('triggers for %j', (payload) => {
    expect(isHoneypotTriggered(payload)).toBe(true);
  });
  it.each([[{ _hp_website: '' }], [{ _hp_website: '   ' }], [{ _hp_website: null }], [{ _hp_website: undefined }], [{}], [{ data: { name: 'a' } }], [null], ['x']])(
    'does not trigger for %j',
    (payload) => {
      expect(isHoneypotTriggered(payload)).toBe(false);
    },
  );
  it('ignores inherited keys', () => {
    expect(isHoneypotTriggered(Object.create({ _hp_website: 'x' }))).toBe(false);
  });
  it('strips trap keys at the root and in data and keeps real fields', () => {
    expect(stripHoneypotFields({ _hp_website: '', name: 'a', data: { _hp_company: '', email: 'b' } })).toEqual({ name: 'a', data: { email: 'b' } });
    expect(stripHoneypotFields({ _hp_website: '', _hp_company: '', message: 'm' })).toEqual({ message: 'm' });
  });
  it('has no server-only Node imports', () => {
    const src = readFileSync(join(__dirname, '../src/features/forms/honeypot.ts'), 'utf8');
    expect(src).not.toMatch(/from ['"](node:|payload|@payloadcms)/);
  });
});

describe('verifyFormCsrfOrigin', () => {
  const saved = process.env.NEXT_PUBLIC_SERVER_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.NEXT_PUBLIC_SERVER_URL;
    else process.env.NEXT_PUBLIC_SERVER_URL = saved;
  });
  const req = (headers: Record<string, string>) => ({ headers: new Headers(headers) });

  it('accepts a matching Origin from env, siteUrl and allowedOrigins', () => {
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://env.test';
    expect(verifyFormCsrfOrigin(req({ origin: 'https://env.test' })).ok).toBe(true);
    expect(verifyFormCsrfOrigin(req({ origin: 'https://site.test' }), { siteUrl: 'https://site.test/' }).ok).toBe(true);
    expect(verifyFormCsrfOrigin(req({ origin: 'https://x.test' }), { allowedOrigins: ['https://x.test'] }).ok).toBe(true);
    expect(verifyFormCsrfOrigin(req({ origin: 'https://env.test', 'sec-fetch-site': 'same-origin' })).ok).toBe(true);
  });
  it('rejects missing, null, malformed, spoofed and cross-site requests', () => {
    process.env.NEXT_PUBLIC_SERVER_URL = 'https://example.com';
    const cases: Array<Record<string, string>> = [
      {},
      { referer: 'https://example.com/page' },
      { origin: 'null' },
      { origin: 'not a url' },
      { origin: 'javascript:alert(1)' },
      { origin: 'https://example.com.evil.com' },
      { origin: 'https://evil.com' },
      { origin: 'https://evil.com', host: 'example.com', 'x-forwarded-host': 'example.com' },
      { origin: 'https://example.com', 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of cases) expect(verifyFormCsrfOrigin(req(headers)).ok, JSON.stringify(headers)).toBe(false);
  });
  it('allows localhost only when configured', () => {
    delete process.env.NEXT_PUBLIC_SERVER_URL;
    expect(verifyFormCsrfOrigin(req({ origin: 'http://localhost:3000' })).ok).toBe(false);
    expect(verifyFormCsrfOrigin(req({ origin: 'http://localhost:3000' }), { allowedOrigins: ['http://localhost:3000'] }).ok).toBe(true);
  });
});
