/** Pure helpers for the public member sign-in and sign-up form. No server imports. */

// eslint-disable-next-line no-control-regex
const BAD = /[\u0000-\u001f\u007f\\]/;
const BLOCKED_PREFIXES = ['/admin', '/api', '/__preview', '/%5f_preview', '/_next', '/setup', '/internal'];
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function decodeRepeatedly(value: string): string | null {
  let current = value;
  for (let i = 0; i < 3; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/** The post-login destination. Anything that is not a plain public path becomes `fallback`. */
export function sanitizeMemberNextPath(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  const value = raw.trim();
  if (value === '' || BAD.test(value) || !value.startsWith('/') || value.startsWith('//')) return fallback;
  const decoded = decodeRepeatedly(value);
  if (decoded === null || BAD.test(decoded) || decoded.startsWith('//')) return fallback;
  const lower = decoded.toLowerCase();
  for (const prefix of BLOCKED_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`) || lower.startsWith(`${prefix}?`) || lower.startsWith(`${prefix}#`)) return fallback;
  }
  if (/^\/[a-z][a-z0-9+.-]*:/i.test(decoded)) return fallback;
  return value;
}

export const MIN_MEMBER_PASSWORD_LENGTH = 12;

export function isPlausibleEmail(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 320 && EMAIL.test(value.trim());
}

/** At least 12 characters with a letter and a digit, and no more than 128 characters. */
export function isStrongMemberPassword(value: unknown): value is string {
  return typeof value === 'string' && value.length >= MIN_MEMBER_PASSWORD_LENGTH && value.length <= 128 && /[A-Za-z]/.test(value) && /\d/.test(value);
}
