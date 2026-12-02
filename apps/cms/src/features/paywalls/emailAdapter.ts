import type { EmailAdapter } from 'payload';
import {
  EmailDeliveryError,
  EmailDriverIdSchema,
  EmailMessageSchema,
  type EmailDriver,
  type EmailMessage,
  type EmailSendResult,
} from '@sartham/sdk/features/paywalls';
import {
  escapeEmailHtml,
  renderFormNotificationEmail,
  renderPasswordResetEmail,
  renderReceiptEmail,
  renderWelcomeEmail,
} from './templates';

export { escapeEmailHtml, renderFormNotificationEmail, renderPasswordResetEmail, renderReceiptEmail, renderWelcomeEmail };

export const EMAIL_TIMEOUT_MS = 10_000;
const DEFAULT_DRIVER = 'smtp';

type Env = Record<string, string | undefined>;
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null;

// ---------------------------------------------------------------------------
// Error taxonomy
// ---------------------------------------------------------------------------

const NETWORK_CODES = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ESOCKET', 'EPIPE', 'ECONNABORTED']);
const TLS_CODES = /^(ERR_TLS|CERT_|DEPTH_ZERO|UNABLE_TO_VERIFY|SELF_SIGNED|EPROTO|ERR_SSL)/;

/** Never copies provider payloads into the message, so secrets cannot leak through logs. */
export function classifyEmailError(error: unknown, driver: string): EmailDeliveryError {
  if (error instanceof EmailDeliveryError) return error;
  const e = isRec(error) ? error : {};
  const status = [e.statusCode, e.status, e.responseCode].find((v): v is number => typeof v === 'number');
  const code = typeof e.code === 'string' ? e.code : '';
  const name = typeof e.name === 'string' ? e.name : '';
  if (TLS_CODES.test(code)) return new EmailDeliveryError(`${driver}: TLS configuration error`, 'config');
  if (name === 'TimeoutError' || name === 'AbortError' || /Timeout/i.test(name) || code === 'ETIMEDOUT') {
    return new EmailDeliveryError(`${driver}: request timed out`, 'transient');
  }
  if (NETWORK_CODES.has(code)) return new EmailDeliveryError(`${driver}: network error ${code}`, 'transient');
  if (status !== undefined) {
    if (status === 429 || status >= 500 || status === 421 || status === 450 || status === 451 || status === 452) {
      return new EmailDeliveryError(`${driver}: provider responded ${status}`, 'transient');
    }
    if (status === 401 || status === 403) return new EmailDeliveryError(`${driver}: credentials rejected`, 'config');
    if (status >= 400) return new EmailDeliveryError(`${driver}: provider rejected the message (${status})`, 'permanent');
  }
  return new EmailDeliveryError(`${driver}: send failed`, 'transient');
}

function withTimeout<T>(promise: Promise<T>, ms: number, driver: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new EmailDeliveryError(`${driver}: request timed out`, 'transient')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => timer && clearTimeout(timer));
}

function requireEnv(env: Env, name: string, driver: string): string {
  const value = env[name]?.trim();
  if (!value) throw new EmailDeliveryError(`${driver}: ${name} is not set`, 'config');
  return value;
}

function senderOf(message: EmailMessage, env: Env): string {
  return message.from ?? env.EMAIL_FROM?.trim() ?? 'noreply@localhost';
}

function parseAddress(value: string): { email: string; name?: string } {
  const match = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
  return match ? { email: match[2].trim(), ...(match[1].trim() ? { name: match[1].trim() } : {}) } : { email: value.trim() };
}

const toList = (to: EmailMessage['to']): string[] => (Array.isArray(to) ? to : [to]);

// ---------------------------------------------------------------------------
// Drivers. Clients are created lazily so boot never needs credentials.
// ---------------------------------------------------------------------------

export interface BrevoLikeClient {
  transactionalEmails: { sendTransacEmail(request: Rec, options?: Rec): Promise<{ messageId?: string }> };
}
export interface ResendLikeClient {
  emails: { send(request: Rec): Promise<{ data?: { id?: string } | null; error?: { statusCode?: number | null; message?: string; name?: string } | null }> };
}
export interface SmtpLikeTransport {
  sendMail(message: Rec): Promise<{ messageId?: string; accepted?: unknown[] }>;
}

export class BrevoEmailDriver implements EmailDriver {
  readonly id = 'brevo';
  constructor(private readonly deps: { client?: BrevoLikeClient; env?: Env } = {}) {}
  async send(message: EmailMessage): Promise<EmailSendResult> {
    const env = this.deps.env ?? process.env;
    try {
      let client = this.deps.client;
      if (!client) {
        const apiKey = requireEnv(env, 'BREVO_API_KEY', 'brevo');
        const { BrevoClient } = await import('@getbrevo/brevo');
        client = new BrevoClient({ apiKey, timeoutInSeconds: EMAIL_TIMEOUT_MS / 1000 }) as unknown as BrevoLikeClient;
      }
      const sender = parseAddress(senderOf(message, env));
      const result = await withTimeout(
        client.transactionalEmails.sendTransacEmail({
          sender,
          to: toList(message.to).map((email) => ({ email })),
          subject: message.subject,
          htmlContent: message.html,
          ...(message.text ? { textContent: message.text } : {}),
          ...(message.replyTo ? { replyTo: parseAddress(message.replyTo) } : {}),
        }),
        EMAIL_TIMEOUT_MS,
        'brevo',
      );
      return { accepted: true, driver: 'brevo', ...(result?.messageId ? { messageId: String(result.messageId) } : {}) };
    } catch (error) {
      throw classifyEmailError(error, 'brevo');
    }
  }
}

export class ResendEmailDriver implements EmailDriver {
  readonly id = 'resend';
  constructor(private readonly deps: { client?: ResendLikeClient; env?: Env } = {}) {}
  async send(message: EmailMessage): Promise<EmailSendResult> {
    const env = this.deps.env ?? process.env;
    try {
      let client = this.deps.client;
      if (!client) {
        const apiKey = requireEnv(env, 'RESEND_API_KEY', 'resend');
        const { Resend } = await import('resend');
        client = new Resend(apiKey) as unknown as ResendLikeClient;
      }
      const { data, error } = await withTimeout(
        client.emails.send({
          from: senderOf(message, env),
          to: toList(message.to),
          subject: message.subject,
          html: message.html,
          ...(message.text ? { text: message.text } : {}),
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
        }),
        EMAIL_TIMEOUT_MS,
        'resend',
      );
      if (error) throw Object.assign(new Error('resend error'), { statusCode: error.statusCode ?? undefined, name: error.name });
      return { accepted: true, driver: 'resend', ...(data?.id ? { messageId: data.id } : {}) };
    } catch (error) {
      throw classifyEmailError(error, 'resend');
    }
  }
}

export class SmtpEmailDriver implements EmailDriver {
  readonly id = 'smtp';
  constructor(private readonly deps: { transport?: SmtpLikeTransport; env?: Env } = {}) {}
  async send(message: EmailMessage): Promise<EmailSendResult> {
    const env = this.deps.env ?? process.env;
    try {
      let transport = this.deps.transport;
      const production = (env.NODE_ENV ?? process.env.NODE_ENV) === 'production';
      const secure = env.SMTP_SECURE === 'true';
      const requireTLS = env.SMTP_REQUIRE_TLS === 'true';
      if (production && !secure && !requireTLS) {
        throw new EmailDeliveryError('smtp: TLS is required in production (set SMTP_SECURE or SMTP_REQUIRE_TLS)', 'config');
      }
      if (!transport) {
        const host = requireEnv(env, 'SMTP_HOST', 'smtp');
        const nodemailer = (await import('nodemailer')).default;
        const user = env.SMTP_USER?.trim();
        transport = nodemailer.createTransport({
          host,
          port: Number(env.SMTP_PORT ?? (secure ? 465 : 587)),
          secure,
          requireTLS,
          ...(user ? { auth: { user, pass: env.SMTP_PASS ?? '' } } : {}),
          connectionTimeout: EMAIL_TIMEOUT_MS,
          greetingTimeout: EMAIL_TIMEOUT_MS,
          socketTimeout: EMAIL_TIMEOUT_MS,
        }) as unknown as SmtpLikeTransport;
      }
      const result = await withTimeout(
        transport.sendMail({
          from: senderOf(message, env),
          to: toList(message.to),
          ...(message.cc ? { cc: message.cc } : {}),
          ...(message.bcc ? { bcc: message.bcc } : {}),
          ...(message.replyTo ? { replyTo: message.replyTo } : {}),
          subject: message.subject,
          html: message.html,
          ...(message.text ? { text: message.text } : {}),
        }),
        EMAIL_TIMEOUT_MS,
        'smtp',
      );
      return { accepted: true, driver: 'smtp', ...(result?.messageId ? { messageId: String(result.messageId) } : {}) };
    } catch (error) {
      throw classifyEmailError(error, 'smtp');
    }
  }
}

// ---------------------------------------------------------------------------
// Open registry
// ---------------------------------------------------------------------------

export type EmailDriverFactory = () => EmailDriver | Promise<EmailDriver>;
const registry = new Map<string, EmailDriverFactory>();

export function registerEmailDriver(id: string, factory: EmailDriverFactory): void {
  const parsed = EmailDriverIdSchema.safeParse(id);
  if (!parsed.success) throw new EmailDeliveryError(`Invalid email driver id "${id}"`, 'config');
  registry.set(parsed.data, factory);
}

export const getRegisteredEmailDrivers = (): string[] => [...registry.keys()].sort();
export const resetEmailDrivers = (): void => registry.clear();

/** Registers `brevo`, `resend` and `smtp` as lazy factories. Safe to call repeatedly. Never reads credentials. */
export function registerDefaultEmailDriver(): void {
  registerEmailDriver('brevo', () => new BrevoEmailDriver());
  registerEmailDriver('resend', () => new ResendEmailDriver());
  registerEmailDriver('smtp', () => new SmtpEmailDriver());
}
export const registerDefaultEmailDrivers = registerDefaultEmailDriver;

/** `EmailSettings.driver`, then `EMAIL_DRIVER`, then `smtp`. */
export function resolveEmailDriverSelection(input: { settingsDriver?: unknown; env?: Env } = {}): string {
  const env = input.env ?? process.env;
  for (const candidate of [input.settingsDriver, env.EMAIL_DRIVER]) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
  }
  return DEFAULT_DRIVER;
}

export interface CreateEmailDriverInput {
  payload?: { findGlobal(args: Rec): Promise<unknown> };
  req?: unknown;
  env?: Env;
}

/** Instantiates only the selected driver. An unknown id fails closed with a `config` error. No failover. */
export async function createEmailDriver(input: CreateEmailDriverInput = {}): Promise<EmailDriver> {
  let settingsDriver: unknown;
  if (input.payload) {
    try {
      const settings = await input.payload.findGlobal({ slug: 'email-settings', depth: 0, ...(input.req ? { req: input.req } : {}) });
      settingsDriver = isRec(settings) ? settings.driver : undefined;
    } catch {
      settingsDriver = undefined;
    }
  }
  const id = resolveEmailDriverSelection({ settingsDriver, env: input.env });
  const factory = registry.get(id);
  if (!factory) throw new EmailDeliveryError(`Unknown email driver "${id}"`, 'config');
  return factory();
}

// ---------------------------------------------------------------------------
// Payload adapter and reset URL guard
// ---------------------------------------------------------------------------

/** True only when `url` is on the trusted origin (and `https:` in production). */
export function validateTrustedResetUrl(url: string, trustedOrigin: string, nodeEnv: string | undefined = process.env.NODE_ENV): boolean {
  try {
    const candidate = new URL(url);
    const trusted = new URL(trustedOrigin);
    if (candidate.origin !== trusted.origin) return false;
    if (candidate.username || candidate.password) return false;
    if (nodeEnv === 'production' && candidate.protocol !== 'https:') return false;
    return true;
  } catch {
    return false;
  }
}

const HREF_RE = /href\s*=\s*["']([^"']+)["']/gi;
const RESET_PATH = /\/reset(?:[-/]|$)/i;

function resetUrlsIn(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(HREF_RE)) {
    const href = m[1].replace(/&amp;/g, '&');
    try {
      if (RESET_PATH.test(new URL(href).pathname)) out.push(href);
    } catch {
      // not an absolute URL: it cannot carry a foreign origin
    }
  }
  return out;
}

async function trustedOriginOf(payload: { findGlobal(args: Rec): Promise<unknown> }): Promise<string | null> {
  try {
    const site = await payload.findGlobal({ slug: 'site-settings', depth: 0 });
    const configured = isRec(site) && typeof site.siteUrl === 'string' ? site.siteUrl : '';
    for (const raw of [configured, process.env.NEXT_PUBLIC_SERVER_URL ?? '']) {
      if (raw.trim()) return new URL(raw.trim()).origin;
    }
  } catch {
    // fall through
  }
  return process.env.NODE_ENV === 'production' ? null : 'http://localhost:3000';
}

/** Routes Payload auth mail (password reset and friends) through the selected `EmailDriver`. */
export function createPayloadEmailAdapter(): EmailAdapter {
  return ({ payload }) => ({
    name: 'sartham-email',
    defaultFromAddress: process.env.EMAIL_FROM?.trim() || 'noreply@localhost',
    defaultFromName: 'Sartham',
    sendEmail: async (message: Rec) => {
      const html = typeof message.html === 'string' ? message.html : '';
      const resetUrls = resetUrlsIn(html);
      if (resetUrls.length > 0) {
        const trusted = await trustedOriginOf(payload as never);
        if (!trusted || resetUrls.some((u) => !validateTrustedResetUrl(u, trusted))) {
          throw new EmailDeliveryError('Refusing to send a reset link that is not on the trusted site origin', 'config');
        }
      }
      const to = Array.isArray(message.to) ? message.to.map(String) : String(message.to ?? '');
      const parsed = EmailMessageSchema.safeParse({
        to,
        subject: message.subject,
        html: html || escapeEmailHtml(String(message.text ?? '')) || '-',
        ...(typeof message.text === 'string' ? { text: message.text } : {}),
        ...(typeof message.from === 'string' ? { from: message.from } : {}),
      });
      if (!parsed.success) throw new EmailDeliveryError('Invalid email message', 'permanent');
      const driver = await createEmailDriver({ payload: payload as never });
      return driver.send(parsed.data);
    },
  });
}
