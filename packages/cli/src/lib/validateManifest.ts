import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { PluginManifestSchema, type PluginManifest } from '@cms/sandbox/manifest';
import { ThemeManifestSchema, type ParsedThemeManifest } from '@sartham/sdk/themes';

export const ALLOWED_PACKAGE_LICENSES = ['MIT', 'Apache-2.0', 'BSD-3-Clause'] as const;
export type AllowedPackageLicense = (typeof ALLOWED_PACKAGE_LICENSES)[number];
export const ALLOWED_PACKAGE_LICENSE_SET: ReadonlySet<string> = new Set(ALLOWED_PACKAGE_LICENSES);

/** Dependencies a theme package may never declare. */
export const FORBIDDEN_THEME_DEPENDENCIES: ReadonlySet<string> = new Set(['framer-motion', 'stripe', '@stripe/stripe-js']);
/** Enterprise-licensed import paths that may never ship in a marketplace package. */
export const FORBIDDEN_ENTERPRISE_DEP_PATTERNS: readonly RegExp[] = [/^@mastra\/.+\/ee(?:\/|$)/, /(?:^|\/)ee(?:\/|$)/];

const REQUIRED_REACT = '19.3.1';
const REQUIRED_TAILWIND = '4.3.5';
const MAX_MANIFEST_BYTES = 256 * 1024;

export type PackageKind = 'theme' | 'plugin';

interface ValidatedBase {
  packageDir: string;
  manifestPath: string;
  license: AllowedPackageLicense;
  slug: string;
  version: string;
}
export interface ValidatedThemePackage extends ValidatedBase {
  kind: 'theme';
  manifest: ParsedThemeManifest;
}
export interface ValidatedPluginPackage extends ValidatedBase {
  kind: 'plugin';
  runtime: 'wasm' | 'trusted';
  manifest: PluginManifest;
}
export type ValidatedPackageManifest = ValidatedThemePackage | ValidatedPluginPackage;

class PackageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PackageValidationError';
  }
}

/** Resolves `relPath` under `rootDir`, refusing `..`, absolute paths and symlink escapes. */
export async function resolveContainedPackagePath(rootDir: string, relPath: string): Promise<string> {
  const cleaned = relPath.replace(/^\.\//, '');
  if (
    !cleaned ||
    path.isAbsolute(cleaned) ||
    cleaned.includes('\0') ||
    cleaned.includes('\\') ||
    cleaned.split('/').some((s) => s === '..')
  ) {
    throw new PackageValidationError(`Unsafe path: ${relPath}`);
  }
  const root = await realpath(rootDir);
  const candidate = path.join(root, cleaned);
  const info = await lstat(candidate);
  if (info.isSymbolicLink()) throw new PackageValidationError(`Symlinks are not allowed: ${relPath}`);
  const real = await realpath(candidate);
  if (real !== root && !real.startsWith(root + path.sep)) {
    throw new PackageValidationError(`Path escapes the package: ${relPath}`);
  }
  return real;
}

function detectKind(raw: Record<string, unknown>): PackageKind {
  if ('engineCompatibility' in raw) return 'theme';
  return 'plugin';
}

async function readPackageJson(packageDir: string): Promise<Record<string, unknown> | undefined> {
  try {
    const file = await resolveContainedPackagePath(packageDir, 'package.json');
    return JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

function dependencyNames(pkg: Record<string, unknown> | undefined): string[] {
  if (!pkg) return [];
  const names: string[] = [];
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    const deps = pkg[field];
    if (deps && typeof deps === 'object') names.push(...Object.keys(deps as Record<string, unknown>));
  }
  return names;
}

export async function validatePackageManifest(packageDir: string): Promise<ValidatedPackageManifest> {
  const manifestPath = await resolveContainedPackagePath(packageDir, 'manifest.json');
  const text = await readFile(manifestPath, 'utf8');
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) throw new PackageValidationError('manifest.json is too large');
  const raw = JSON.parse(text) as Record<string, unknown>;
  const license = raw.license;
  if (typeof license !== 'string' || !ALLOWED_PACKAGE_LICENSE_SET.has(license)) {
    throw new PackageValidationError(`License ${String(license)} is not allowed (MIT, Apache-2.0, BSD-3-Clause only)`);
  }

  const pkg = await readPackageJson(packageDir);
  if (pkg && typeof pkg.license === 'string' && !ALLOWED_PACKAGE_LICENSE_SET.has(pkg.license)) {
    throw new PackageValidationError(`package.json license ${pkg.license} is not allowed`);
  }
  const deps = dependencyNames(pkg);
  for (const dep of deps) {
    if (FORBIDDEN_ENTERPRISE_DEP_PATTERNS.some((re) => re.test(dep))) {
      throw new PackageValidationError(`Enterprise dependency ${dep} is not allowed`);
    }
  }

  const kind = detectKind(raw);
  if (kind === 'theme') {
    const manifest = ThemeManifestSchema.parse(raw);
    const engines = manifest.engineCompatibility;
    if (engines.react !== undefined && engines.react !== REQUIRED_REACT) {
      throw new PackageValidationError(`engineCompatibility.react must be ${REQUIRED_REACT}`);
    }
    if (engines.tailwind !== undefined && engines.tailwind !== REQUIRED_TAILWIND) {
      throw new PackageValidationError(`engineCompatibility.tailwind must be ${REQUIRED_TAILWIND}`);
    }
    for (const dep of deps) {
      if (FORBIDDEN_THEME_DEPENDENCIES.has(dep)) throw new PackageValidationError(`Theme dependency ${dep} is not allowed`);
    }
    for (const entry of [manifest.entrypoints.ui, manifest.entrypoints.styles]) {
      if (entry.includes('..')) throw new PackageValidationError(`Unsafe entrypoint ${entry}`);
    }
    return {
      kind,
      packageDir,
      manifestPath,
      manifest,
      license: manifest.license,
      slug: manifest.slug,
      version: manifest.version,
    };
  }

  const manifest = PluginManifestSchema.parse(raw);
  return {
    kind,
    packageDir,
    manifestPath,
    manifest,
    runtime: manifest.runtime,
    license: manifest.license,
    slug: manifest.slug,
    version: manifest.version,
  };
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return createHash('sha256').update(await readFile(filePath)).digest('hex');
}

export async function computeArtifactChecksums(rootDir: string, relPaths: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const keys = relPaths.map((rel) => rel.replace(/^\.\//, '')).sort();
  for (const rel of keys) {
    const file = await resolveContainedPackagePath(rootDir, rel);
    out[rel] = await computeFileSha256(file);
  }
  return out;
}

/** Deterministic JSON: object keys sorted at every level. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function unsignedPayload(payload: Record<string, unknown>): Buffer {
  const { marketplaceSignature: _ignored, ...rest } = payload;
  return Buffer.from(canonicalJson(rest));
}

const isPem = (key: string) => key.includes('-----BEGIN');

/** Signs with an Ed25519 PEM private key (`ed25519:<base64>`) or an HMAC secret of 16+ chars (`hmac-sha256:<hex>`). */
export function signMarketplaceManifest(payload: Record<string, unknown>, signKey: string): string {
  const data = unsignedPayload(payload);
  if (isPem(signKey)) {
    const sig = cryptoSign(null, data, createPrivateKey(signKey));
    return `ed25519:${sig.toString('base64')}`;
  }
  if (signKey.length < 16) throw new PackageValidationError('HMAC signing key must be at least 16 characters');
  return `hmac-sha256:${createHmac('sha256', signKey).update(data).digest('hex')}`;
}

export function verifyMarketplaceSignature(payload: Record<string, unknown>, signature: string, verifyKey: string): boolean {
  try {
    const data = unsignedPayload(payload);
    if (signature.startsWith('ed25519:')) {
      if (!isPem(verifyKey)) return false;
      return cryptoVerify(null, data, createPublicKey(verifyKey), Buffer.from(signature.slice(8), 'base64'));
    }
    if (signature.startsWith('hmac-sha256:')) {
      if (verifyKey.length < 16) return false;
      const expected = Buffer.from(createHmac('sha256', verifyKey).update(data).digest('hex'));
      const given = Buffer.from(signature.slice(12));
      return expected.length === given.length && timingSafeEqual(expected, given);
    }
    return false;
  } catch {
    return false;
  }
}
