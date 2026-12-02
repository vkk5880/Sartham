/** Transactional email templates. Every dynamic value is escaped, and every link must be http(s). */

export function escapeEmailHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Returns the normalized URL, or throws for anything that is not a clean `http:` or `https:` URL. */
export function assertSafeEmailUrl(value: unknown): string {
  if (typeof value !== 'string' || value === '' || CONTROL.test(value)) throw new Error('[EMAIL TEMPLATE ERROR] Unsafe URL.');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('[EMAIL TEMPLATE ERROR] Unsafe URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('[EMAIL TEMPLATE ERROR] Unsafe URL.');
  if (url.username || url.password) throw new Error('[EMAIL TEMPLATE ERROR] Unsafe URL.');
  return url.href;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const subjectSafe = (value: unknown): string => String(value ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);

const shell = (siteName: string, body: string): string =>
  `<div style="font-family:system-ui,sans-serif;max-width:560px;margin:0 auto;padding:24px"><h1 style="font-size:18px">${escapeEmailHtml(siteName)}</h1>${body}</div>`;

const button = (href: string, label: string): string =>
  `<p><a href="${escapeEmailHtml(href)}" style="display:inline-block;padding:10px 16px;background:#111;color:#fff;border-radius:6px;text-decoration:none">${escapeEmailHtml(label)}</a></p>`;

export function renderWelcomeEmail(input: { name?: string; siteName: string; accountUrl: string; planName?: string }): RenderedEmail {
  const url = assertSafeEmailUrl(input.accountUrl);
  const greeting = input.name ? `Hi ${input.name},` : 'Hi,';
  const plan = input.planName ? ` Your ${input.planName} plan is active.` : '';
  return {
    subject: subjectSafe(`Welcome to ${input.siteName}`),
    html: shell(
      input.siteName,
      `<p>${escapeEmailHtml(greeting)}</p><p>Thanks for subscribing.${escapeEmailHtml(plan)}</p>${button(url, 'Open your account')}`,
    ),
    text: `${greeting}\n\nThanks for subscribing.${plan}\n\n${url}`,
  };
}

export function renderReceiptEmail(input: {
  name?: string;
  siteName: string;
  amount: number;
  currency: string;
  planName?: string;
  receiptUrl?: string;
}): RenderedEmail {
  const money = `${(input.amount / 100).toFixed(2)} ${input.currency.toUpperCase()}`;
  const link = input.receiptUrl ? assertSafeEmailUrl(input.receiptUrl) : undefined;
  return {
    subject: subjectSafe(`Your receipt from ${input.siteName}`),
    html: shell(
      input.siteName,
      `<p>${escapeEmailHtml(input.name ? `Hi ${input.name},` : 'Hi,')}</p><p>We received your payment of <strong>${escapeEmailHtml(money)}</strong>${
        input.planName ? ` for ${escapeEmailHtml(input.planName)}` : ''
      }.</p>${link ? button(link, 'View receipt') : ''}`,
    ),
    text: `Payment received: ${money}${input.planName ? ` for ${input.planName}` : ''}${link ? `\n${link}` : ''}`,
  };
}

export function renderPasswordResetEmail(input: { siteName: string; resetUrl: string }): RenderedEmail {
  const url = assertSafeEmailUrl(input.resetUrl);
  return {
    subject: subjectSafe(`Reset your ${input.siteName} password`),
    html: shell(input.siteName, `<p>Use the button below to choose a new password. It expires soon.</p>${button(url, 'Reset password')}`),
    text: `Reset your password: ${url}`,
  };
}

export function renderFormNotificationEmail(input: {
  siteName: string;
  formTitle: string;
  fields: ReadonlyArray<{ label: string; value: string }>;
}): RenderedEmail {
  const rows = input.fields
    .map((f) => `<tr><th align="left" style="padding:4px 12px 4px 0">${escapeEmailHtml(f.label)}</th><td>${escapeEmailHtml(f.value)}</td></tr>`)
    .join('');
  return {
    subject: subjectSafe(`New submission: ${input.formTitle}`),
    html: shell(input.siteName, `<p>New submission for <strong>${escapeEmailHtml(input.formTitle)}</strong>.</p><table>${rows}</table>`),
    text: [`New submission: ${input.formTitle}`, ...input.fields.map((f) => `${f.label}: ${f.value}`)].join('\n'),
  };
}
