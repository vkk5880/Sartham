import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { ThemeManifestSchema, type ParsedThemeManifest } from '@sartham/sdk/themes';
import { resolveThemeAssetPath } from '@/lib/themes/paths';
import { resolveThemeAssetUrl } from '@/lib/themes/registry';

/**
 * Server-side trust gate for Zone 3 theme bundles. Same-origin ESM is NOT a sandbox: a bundle may
 * run only after operator approval (DB record), capability validation and a SHA-256 digest match.
 */

/** Lowercase 64-character hex SHA-256 digest. */
export type NormalizedSha256 = string & { readonly __brand: 'NormalizedSha256' };

/** One entry of `ThemeTokens.approvedThemeBundles`, written only by a superadmin. */
export type ApprovedThemeApprovalRecord = {
  slug: string;
  version: string;
  sha256: string;
  approved: boolean;
  /** Capabilities the operator approved: `puckBlocks`, `customSlots`. */
  allowedCapabilities?: string[];
  /** When present, every manifest `puckBlocks` entry must be listed here. */
  allowedPuckBlocks?: string[];
};

export type ApprovedThemeBundleDescriptor = {
  slug: string;
  version: string;
  moduleUrl: string;
  expectedSha256: NormalizedSha256;
  approved: true;
  allowedPuckBlocks: string[];
  allowedCapabilities: string[];
};

export type ResolveApprovedThemeBundleParams = {
  slug: string;
  version: string;
  /** The `approvedThemeBundles` array read from the `theme-tokens` global. */
  approvals: unknown;
  /** The scanned theme manifest (unvalidated input is re-parsed here). */
  manifest: unknown;
};

const HEX64 = /^[0-9a-fA-F]{64}$/;
const SRI = /^sha256-([A-Za-z0-9+/]{43}=)$/;

/** Accepts `sha256-<base64>` or 64-char hex. Returns lowercase hex, or `null`. */
export function normalizeSha256Digest(rawDigest: unknown): NormalizedSha256 | null {
  if (typeof rawDigest !== 'string') return null;
  const value = rawDigest.trim();
  if (HEX64.test(value)) return value.toLowerCase() as NormalizedSha256;
  const match = SRI.exec(value);
  if (!match) return null;
  const hex = Buffer.from(match[1], 'base64').toString('hex');
  return HEX64.test(hex) ? (hex as NormalizedSha256) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return null;
  return value as string[];
}

/**
 * Returns a descriptor only when the DB approval record, the validated manifest, the declared
 * capabilities and the on-disk bundle digest all agree. Any failure returns `null` (fail closed).
 */
export function resolveApprovedThemeBundle(params: ResolveApprovedThemeBundleParams): ApprovedThemeBundleDescriptor | null {
  const { slug, version } = params;
  if (typeof slug !== 'string' || typeof version !== 'string' || !Array.isArray(params.approvals)) return null;

  const record = params.approvals.find(
    (entry): entry is Record<string, unknown> => isRecord(entry) && entry.slug === slug && entry.version === version,
  );
  if (!record || record.approved !== true) return null;

  const expected = normalizeSha256Digest(record.sha256);
  if (!expected) return null;

  const parsed = ThemeManifestSchema.safeParse(params.manifest);
  if (!parsed.success) return null;
  const manifest: ParsedThemeManifest = parsed.data;
  if (manifest.slug !== slug || manifest.version !== version) return null;

  const approvedCaps = stringList(record.allowedCapabilities);
  const approvedBlocks = stringList(record.allowedPuckBlocks);
  if (!approvedCaps || !approvedBlocks) return null;

  const declaredCaps: string[] = [];
  if (manifest.puckBlocks.length > 0) declaredCaps.push('puckBlocks');
  if ((manifest.customSlots?.length ?? 0) > 0) declaredCaps.push('customSlots');
  if (declaredCaps.some((cap) => !approvedCaps.includes(cap))) return null;
  if (record.allowedPuckBlocks !== undefined && manifest.puckBlocks.some((b) => !approvedBlocks.includes(b))) return null;

  const diskPath = resolveThemeAssetPath(slug, manifest.entrypoints.ui);
  if (!diskPath) return null;
  let actual: string;
  try {
    actual = createHash('sha256').update(fs.readFileSync(diskPath)).digest('hex');
  } catch {
    return null;
  }
  if (actual !== expected) return null;

  return {
    slug,
    version,
    moduleUrl: resolveThemeAssetUrl(slug, version, manifest.entrypoints.ui),
    expectedSha256: expected,
    approved: true,
    allowedPuckBlocks: [...manifest.puckBlocks],
    allowedCapabilities: declaredCaps,
  };
}
