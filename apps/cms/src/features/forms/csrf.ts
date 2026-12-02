/**
 * Origin-based CSRF guard for the public submit endpoint. The allowlist comes only from options and
 * `NEXT_PUBLIC_SERVER_URL`. `Referer`, `Host` and `X-Forwarded-Host` are never trusted.
 */
export interface FormCsrfOptions {
  allowedOrigins?: readonly string[];
  siteUrl?: string;
}

export interface FormCsrfResult {
  ok: boolean;
  reason?: string;
}

function originOf(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function verifyFormCsrfOrigin(request: Pick<Request, 'headers'>, options: FormCsrfOptions = {}): FormCsrfResult {
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite === 'cross-site') return { ok: false, reason: 'cross-site' };

  const raw = request.headers.get('origin');
  if (!raw || raw === 'null') return { ok: false, reason: 'missing-origin' };
  const origin = originOf(raw);
  if (!origin) return { ok: false, reason: 'malformed-origin' };

  const allowed = new Set<string>();
  for (const candidate of [...(options.allowedOrigins ?? []), options.siteUrl, process.env.NEXT_PUBLIC_SERVER_URL]) {
    const o = originOf(candidate);
    if (o) allowed.add(o);
  }
  return allowed.has(origin) ? { ok: true } : { ok: false, reason: 'origin-not-allowed' };
}
