import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmailDeliveryError } from '@sartham/sdk/features/paywalls';
import {
  BrevoEmailDriver,
  ResendEmailDriver,
  SmtpEmailDriver,
  classifyEmailError,
  createEmailDriver,
  createPayloadEmailAdapter,
  getRegisteredEmailDrivers,
  registerDefaultEmailDriver,
  registerEmailDriver,
  resetEmailDrivers,
  resolveEmailDriverSelection,
  validateTrustedResetUrl,
} from '@/features/paywalls/emailAdapter';
import {
  escapeEmailHtml,
  renderFormNotificationEmail,
  renderPasswordResetEmail,
  renderReceiptEmail,
  renderWelcomeEmail,
} from '@/features/paywalls/templates';

const message = { to: 'a@example.com', subject: 'Hi', html: '<p>x</p>', from: 'Site <site@example.com>' };

beforeEach(() => {
  resetEmailDrivers();
});
afterEach(() => vi.useRealTimers());

describe('registry and selection', () => {
  it('pre-registers brevo, resend and smtp lazily without credentials and resolves plugin drivers', async () => {
    registerDefaultEmailDriver();
    expect(getRegisteredEmailDrivers()).toEqual(['brevo', 'resend', 'smtp']);
    const stub = { id: 'postmark', send: vi.fn(async () => ({ accepted: true, driver: 'postmark' })) };
    registerEmailDriver('postmark', () => stub);
    expect((await createEmailDriver({ env: { EMAIL_DRIVER: 'postmark' } })).id).toBe('postmark');
  });
  it('EmailSettings.driver beats EMAIL_DRIVER beats smtp', async () => {
    expect(resolveEmailDriverSelection({ settingsDriver: 'brevo', env: { EMAIL_DRIVER: 'resend' } })).toBe('brevo');
    expect(resolveEmailDriverSelection({ env: { EMAIL_DRIVER: 'resend' } })).toBe('resend');
    expect(resolveEmailDriverSelection({ env: {} })).toBe('smtp');
    registerDefaultEmailDriver();
    const payload = { findGlobal: vi.fn(async () => ({ driver: 'resend' })) };
    expect((await createEmailDriver({ payload, env: { EMAIL_DRIVER: 'brevo' } })).id).toBe('resend');
  });
  it('fails closed on an unknown driver, and rejects bad ids', async () => {
    registerDefaultEmailDriver();
    await expect(createEmailDriver({ env: { EMAIL_DRIVER: 'nope' } })).rejects.toMatchObject({ kind: 'config' });
    expect(() => registerEmailDriver('Bad Id', () => ({ id: 'x', send: async () => ({ accepted: true, driver: 'x' }) }))).toThrow();
  });
});

describe('drivers with injected transports', () => {
  it('brevo delivers through its client', async () => {
    const send = vi.fn(async () => ({ messageId: 'b1' }));
    const result = await new BrevoEmailDriver({ client: { transactionalEmails: { sendTransacEmail: send } }, env: {} }).send(message);
    expect(result).toMatchObject({ accepted: true, driver: 'brevo', messageId: 'b1' });
    expect((send.mock.calls[0] as any)[0]).toMatchObject({ subject: 'Hi', sender: { email: 'site@example.com', name: 'Site' } });
  });
  it('resend delivers and maps provider errors', async () => {
    const ok = vi.fn(async () => ({ data: { id: 'r1' }, error: null }));
    expect(await new ResendEmailDriver({ client: { emails: { send: ok } }, env: {} }).send(message)).toMatchObject({ messageId: 'r1' });
    const rate = vi.fn(async () => ({ data: null, error: { statusCode: 429, message: 'slow down' } }));
    await expect(new ResendEmailDriver({ client: { emails: { send: rate } }, env: {} }).send(message)).rejects.toMatchObject({ kind: 'transient' });
  });
  it('smtp delivers through its transport', async () => {
    const sendMail = vi.fn(async () => ({ messageId: 's1' }));
    expect(await new SmtpEmailDriver({ transport: { sendMail }, env: {} }).send(message)).toMatchObject({ messageId: 's1', driver: 'smtp' });
  });
  it('missing credentials are a config error at send time, not at boot', async () => {
    await expect(new BrevoEmailDriver({ env: {} }).send(message)).rejects.toMatchObject({ kind: 'config' });
    await expect(new ResendEmailDriver({ env: {} }).send(message)).rejects.toMatchObject({ kind: 'config' });
    await expect(new SmtpEmailDriver({ env: {} }).send(message)).rejects.toMatchObject({ kind: 'config' });
  });
  it('production SMTP without TLS is a config error', async () => {
    const sendMail = vi.fn();
    await expect(new SmtpEmailDriver({ transport: { sendMail }, env: { NODE_ENV: 'production' } }).send(message)).rejects.toMatchObject({ kind: 'config' });
    expect(sendMail).not.toHaveBeenCalled();
    await expect(
      new SmtpEmailDriver({ transport: { sendMail: async () => ({ messageId: 'x' }) }, env: { NODE_ENV: 'production', SMTP_SECURE: 'true' } }).send(message),
    ).resolves.toBeTruthy();
  });
  it('enforces a 10,000 ms timeout on every driver', async () => {
    vi.useFakeTimers();
    const never = new Promise<never>(() => {});
    const drivers = [
      new BrevoEmailDriver({ client: { transactionalEmails: { sendTransacEmail: () => never } }, env: {} }),
      new ResendEmailDriver({ client: { emails: { send: () => never } }, env: {} }),
      new SmtpEmailDriver({ transport: { sendMail: () => never }, env: {} }),
    ];
    for (const driver of drivers) {
      const pending = driver.send(message).catch((e) => e);
      await vi.advanceTimersByTimeAsync(10_001);
      const error = await pending;
      expect(error).toBeInstanceOf(EmailDeliveryError);
      expect(error.kind).toBe('transient');
    }
  });
});

describe('error classification', () => {
  it.each([
    [{ statusCode: 429 }, 'transient'],
    [{ statusCode: 503 }, 'transient'],
    [{ name: 'TimeoutError' }, 'transient'],
    [{ code: 'ECONNRESET' }, 'transient'],
    [{ statusCode: 400 }, 'permanent'],
    [{ statusCode: 422 }, 'permanent'],
    [{ statusCode: 401 }, 'config'],
    [{ code: 'ERR_TLS_CERT_ALTNAME_INVALID' }, 'config'],
  ])('%j -> %s', (error, kind) => {
    expect(classifyEmailError(error, 'x').kind).toBe(kind);
  });
  it('does not fail over to another driver after a transient failure', async () => {
    const other = vi.fn();
    registerEmailDriver('first', () => ({ id: 'first', send: async () => { throw new EmailDeliveryError('boom', 'transient'); } }));
    registerEmailDriver('second', () => ({ id: 'second', send: other }));
    const driver = await createEmailDriver({ env: { EMAIL_DRIVER: 'first' } });
    await expect(driver.send(message)).rejects.toMatchObject({ kind: 'transient' });
    expect(other).not.toHaveBeenCalled();
  });
  it('never puts credentials in error messages', () => {
    const e = classifyEmailError({ statusCode: 401, message: 'key sk_live_SECRET rejected' }, 'resend');
    expect(e.message).not.toContain('SECRET');
  });
});

describe('Payload adapter', () => {
  it('routes mail through the selected driver and rejects foreign reset origins', async () => {
    const send = vi.fn(async () => ({ accepted: true, driver: 'cap' }));
    registerEmailDriver('cap', () => ({ id: 'cap', send }));
    process.env.EMAIL_DRIVER = 'cap';
    const payload = { findGlobal: vi.fn(async ({ slug }: any) => (slug === 'site-settings' ? { siteUrl: 'https://acme.test' } : { driver: null })) };
    const adapter = createPayloadEmailAdapter()({ payload: payload as never });
    await adapter.sendEmail({ to: 'u@example.com', subject: 'Reset', html: '<a href="https://acme.test/admin/reset/abc">go</a>' });
    expect(send).toHaveBeenCalledTimes(1);
    send.mockClear();
    await expect(
      adapter.sendEmail({ to: 'u@example.com', subject: 'Reset', html: '<a href="https://evil.test/admin/reset/abc">go</a>' }),
    ).rejects.toMatchObject({ kind: 'config' });
    expect(send).not.toHaveBeenCalled();
    delete process.env.EMAIL_DRIVER;
  });
  it('validateTrustedResetUrl', () => {
    expect(validateTrustedResetUrl('https://acme.test/admin/reset/x', 'https://acme.test')).toBe(true);
    expect(validateTrustedResetUrl('https://evil.test/x', 'https://acme.test')).toBe(false);
    expect(validateTrustedResetUrl('http://acme.test/x', 'https://acme.test')).toBe(false);
    expect(validateTrustedResetUrl('http://acme.test/x', 'http://acme.test', 'production')).toBe(false);
    expect(validateTrustedResetUrl('not a url', 'https://acme.test')).toBe(false);
  });
});

describe('templates', () => {
  it('escape dynamic values', () => {
    expect(escapeEmailHtml(`<script>alert('x')</script>&"`)).toBe('&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;&quot;');
    const welcome = renderWelcomeEmail({ name: '<script>x</script>', siteName: 'A&B', accountUrl: 'https://acme.test/account' });
    expect(welcome.html).not.toContain('<script>');
    expect(welcome.html).toContain('A&amp;B');
    const form = renderFormNotificationEmail({ siteName: 'S', formTitle: '<b>F</b>', fields: [{ label: 'Msg', value: '<script>alert(1)</script>' }] });
    expect(form.html).not.toContain('<script>');
    expect(renderReceiptEmail({ siteName: 'S', amount: 900, currency: 'usd', receiptUrl: 'https://acme.test/r' }).html).toContain('9.00 USD');
  });
  it('rejects javascript: and data: links', () => {
    expect(() => renderPasswordResetEmail({ siteName: 'S', resetUrl: 'javascript:alert(1)' })).toThrow();
    expect(() => renderWelcomeEmail({ siteName: 'S', accountUrl: 'data:text/html,x' })).toThrow();
    expect(() => renderReceiptEmail({ siteName: 'S', amount: 1, currency: 'usd', receiptUrl: 'javascript:1' })).toThrow();
  });
});
