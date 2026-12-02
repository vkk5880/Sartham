import { createHash } from 'node:crypto';
import { version as reactVersion } from 'react';
import { buildThemeModeInitScript, type ThemeColorScheme } from '@/components/ThemeModeScript';

/** React version the host bridge and the shim route both serve. The shim route rejects any other version. */
export const HOST_REACT_ABI_VERSION: string = reactVersion;

/** Inline bootstrap script that Next.js emits at the start of every App Router HTML document. */
export const NEXT_FLIGHT_BOOTSTRAP_SCRIPT = '(self.__next_f=self.__next_f||[]).push([0])';

export type CspPlane = 'public' | 'preview' | 'admin';

export type ThemeImportMap = {
  imports: Record<string, string>;
  integrity?: Record<string, string>;
};

export type BuildThemeCspHeaderOptions = {
  plane: CspPlane;
  /** Per-request nonce. Rejected on the `public` plane, which must stay cache-pure. */
  nonce?: string;
  /** Extra inline-script hashes, for example from `extractInlineScriptHashes`. */
  extraScriptHashes?: readonly string[];
  /** Adds `'unsafe-eval'` for the Next.js dev server only. Never set in production. */
  allowDevEval?: boolean;
};

const SHIM_SPECIFIERS = ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime'] as const;
const COLOR_SCHEMES: readonly ThemeColorScheme[] = ['auto', 'light', 'dark'];
const NONCE_PATTERN = /^[A-Za-z0-9+/_=-]{8,128}$/;
const HASH_PATTERN = /^'sha256-[A-Za-z0-9+/]{43}='$/;

export function buildThemeImportMap(integrity?: Readonly<Record<string, string>>): ThemeImportMap {
  const imports: Record<string, string> = {};
  for (const specifier of SHIM_SPECIFIERS) {
    imports[specifier] = `/api/runtime/shim/${HOST_REACT_ABI_VERSION}/${specifier}`;
  }
  const map: ThemeImportMap = { imports };
  if (integrity) {
    const picked: Record<string, string> = {};
    for (const url of Object.values(imports)) {
      const digest = integrity[url];
      if (typeof digest === 'string' && /^sha(256|384|512)-[A-Za-z0-9+/=]+$/.test(digest)) picked[url] = digest;
    }
    if (Object.keys(picked).length > 0) map.integrity = picked;
  }
  return map;
}

/** Deterministic JSON for the `<script type="importmap">` body. `<` is escaped so it cannot close the tag. */
export function serializeThemeImportMap(integrity?: Readonly<Record<string, string>>): string {
  return JSON.stringify(buildThemeImportMap(integrity)).replace(/</g, '\\u003c');
}

/** CSP source token (`'sha256-...'`) for an inline script body, hashed exactly as the browser sees it. */
export function computeScriptSha256(scriptBody: string): string {
  return `'sha256-${createHash('sha256').update(scriptBody, 'utf8').digest('base64')}'`;
}

const INLINE_SCRIPT = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

/** Hashes every inline `<script>` (no `src`) in an HTML string. Returns unique, sorted CSP tokens. */
export function extractInlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    if (/\bsrc\s*=/i.test(attrs) || body.length === 0) continue;
    hashes.add(computeScriptSha256(body));
  }
  return [...hashes].sort();
}

function deterministicScriptHashes(): string[] {
  const hashes = new Set<string>();
  hashes.add(computeScriptSha256(serializeThemeImportMap()));
  hashes.add(computeScriptSha256(NEXT_FLIGHT_BOOTSTRAP_SCRIPT));
  for (const scheme of COLOR_SCHEMES) hashes.add(computeScriptSha256(buildThemeModeInitScript(scheme)));
  return [...hashes];
}

/** Builds the `Content-Security-Policy` value for one route plane. Never emits `'unsafe-inline'` in `script-src`. */
export function buildThemeCspHeader(options: BuildThemeCspHeaderOptions): string {
  const { plane, nonce, extraScriptHashes = [], allowDevEval = false } = options;
  if (plane !== 'public' && plane !== 'preview' && plane !== 'admin') {
    throw new Error(`[CSP ERROR] Unknown CSP plane: ${String(plane)}`);
  }
  if (plane === 'public' && nonce !== undefined) {
    throw new Error('[CSP ERROR] The public plane must not use a per-request nonce.');
  }
  if (nonce !== undefined && !NONCE_PATTERN.test(nonce)) {
    throw new Error('[CSP ERROR] Invalid CSP nonce.');
  }
  for (const hash of extraScriptHashes) {
    if (!HASH_PATTERN.test(hash)) throw new Error('[CSP ERROR] Invalid script hash token.');
  }

  const scriptSources = ["'self'", ...new Set([...deterministicScriptHashes(), ...extraScriptHashes])];
  if (nonce !== undefined) scriptSources.push(`'nonce-${nonce}'`);
  if (allowDevEval) scriptSources.push("'unsafe-eval'");

  const styleSrc =
    plane === 'admin'
      ? "style-src 'self' 'unsafe-inline' data: https://rsms.me"
      : "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com";
  const fontSrc =
    plane === 'admin'
      ? "font-src 'self' data: https://rsms.me"
      : "font-src 'self' data: https://fonts.gstatic.com";

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSources.join(' ')}`,
    styleSrc,
    fontSrc,
    "img-src 'self' data: blob: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    plane === 'public' ? "frame-ancestors 'none'" : "frame-ancestors 'self'",
  ];
  if (plane === 'admin') directives.push("frame-src 'self'");
  return directives.join('; ');
}
