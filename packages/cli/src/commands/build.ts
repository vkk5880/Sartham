import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { watch as fsWatch } from 'node:fs';
import path from 'node:path';
import {
  bundleServerArtifact,
  bundleUiEsm,
  HOST_EXTERNAL_REACT_PACKAGES,
  type BundleArtifactResult,
} from '../lib/bundleEsm';
import { compileTailwindCss } from '../lib/compileTailwind';
import { runSecurityScan, type CveFinding, type SecurityScanReport } from '../lib/securityScan';
import { signMarketplaceManifest, validatePackageManifest } from '../lib/validateManifest';

export interface BuildCommandOptions {
  entryDir: string;
  outDir?: string;
  watch?: boolean;
  publishCheck?: boolean;
  verifyImportMap?: boolean;
  signKey?: string;
  minify?: boolean;
  /** Overrides the dependency audit used by `--publish-check` (defaults to `pnpm audit`). */
  auditHook?: (packageDir: string) => Promise<CveFinding[]>;
}

export interface BuildCommandResult {
  kind: 'theme' | 'plugin';
  slug: string;
  outDir: string;
  manifestPath: string;
  checksumsPath: string;
  artifacts: string[];
  checksums: Record<string, string>;
  securityReport: SecurityScanReport;
  marketplaceSignature?: string;
  importMapVerified?: boolean;
  durationMs: number;
}

/** Specifiers each host shim route can serve. */
const HOST_SHIM_PACKAGES: ReadonlySet<string> = new Set(HOST_EXTERNAL_REACT_PACKAGES);
const SANDBOX_SHIM_PACKAGES: ReadonlySet<string> = new Set(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime']);

class BuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BuildError';
  }
}

function takeValue(argv: readonly string[], i: number, flag: string): string {
  const value = argv[i + 1];
  if (value === undefined || value.startsWith('--')) throw new BuildError(`${flag} needs a value`);
  return value;
}

export function parseBuildCliArgs(argv: readonly string[]): BuildCommandOptions {
  const opts: BuildCommandOptions = { entryDir: process.cwd() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--entry':
        opts.entryDir = path.resolve(takeValue(argv, i++, arg));
        break;
      case '--out':
        opts.outDir = path.resolve(takeValue(argv, i++, arg));
        break;
      case '--sign-key':
        opts.signKey = takeValue(argv, i++, arg);
        break;
      case '--watch':
        opts.watch = true;
        break;
      case '--publish-check':
        opts.publishCheck = true;
        break;
      case '--verify-import-map':
        opts.verifyImportMap = true;
        break;
      case '--minify':
        opts.minify = true;
        break;
      default:
        throw new BuildError(`Unknown option ${String(arg)}`);
    }
  }
  return opts;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function firstExisting(dir: string, names: readonly string[]): Promise<string | undefined> {
  for (const name of names) {
    const file = path.join(dir, name);
    if (await exists(file)) return file;
  }
  return undefined;
}

function defaultOutDir(kind: 'theme' | 'plugin', slug: string): string {
  const dataDir = process.env.CMS_DATA_DIR || path.resolve('data');
  return path.join(dataDir, kind === 'theme' ? 'themes' : 'plugins', slug);
}

function assertImportMap(ui: BundleArtifactResult, kind: 'theme' | 'plugin'): void {
  const allowed = kind === 'plugin' ? SANDBOX_SHIM_PACKAGES : HOST_SHIM_PACKAGES;
  const bad = ui.externals.filter((s) => !allowed.has(s));
  if (bad.length > 0) {
    throw new BuildError(`ui.esm.js imports specifiers the host import map cannot serve: ${bad.join(', ')}`);
  }
}

async function buildOnce(options: BuildCommandOptions): Promise<BuildCommandResult> {
  const started = performance.now();
  const entryDir = path.resolve(options.entryDir);
  const validated = await validatePackageManifest(entryDir);
  const kind = validated.kind;
  const runtime = validated.kind === 'plugin' ? validated.runtime : 'wasm';
  const networkAllowlist = validated.kind === 'plugin' ? validated.manifest.networkAllowlist : [];

  const enforce = Boolean(options.publishCheck || options.signKey || runtime === 'trusted');
  const securityReport = await runSecurityScan({
    packageDir: entryDir,
    runtime,
    kind,
    networkAllowlist,
    checkAudit: Boolean(options.publishCheck),
    auditHook: options.auditHook,
  });
  if (enforce && !securityReport.passed) {
    const summary = securityReport.findings.map((f) => `${f.code}${f.file ? ` (${f.file}:${f.line ?? 0})` : ''}`).join(', ');
    throw new BuildError(`Security scan failed: ${summary}`);
  }

  const finalOut = path.resolve(options.outDir ?? defaultOutDir(kind, validated.slug));
  const staging = `${finalOut}.staging-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });

  try {
    const src = path.join(entryDir, 'src');
    const artifacts: BundleArtifactResult[] = [];
    let ui: BundleArtifactResult | undefined;

    const uiEntry =
      kind === 'theme'
        ? await firstExisting(src, ['index.tsx', 'index.ts', 'ui.tsx'])
        : await firstExisting(src, ['ui.tsx', 'ui.ts']);
    if (kind === 'theme' && !uiEntry) throw new BuildError('Theme needs src/index.tsx');
    if (uiEntry) {
      ui = await bundleUiEsm({ entryPath: uiEntry, outDir: staging, kind, runtime, minify: options.minify });
      artifacts.push(ui);
    }

    if (kind === 'plugin') {
      const serverEntry = await firstExisting(src, ['index.ts', 'index.js', 'server.ts']);
      if (!serverEntry) throw new BuildError('Plugin needs src/index.ts');
      artifacts.push(await bundleServerArtifact({ entryPath: serverEntry, outDir: staging, kind, runtime, minify: options.minify }));
    }

    const cssEntry = await firstExisting(src, ['styles.css']);
    if (cssEntry) {
      const out = await compileTailwindCss({
        inputCssPath: cssEntry,
        contentGlobs: ['src/**/*.{ts,tsx,js,jsx}'],
        outPath: path.join(staging, 'dist', 'styles.css'),
        cwd: entryDir,
        minify: options.minify,
      });
      artifacts.push({ outPath: out.outPath, relPath: 'dist/styles.css', sha256: out.sha256, bytes: out.bytes, externals: [], exports: [] });
    } else if (kind === 'theme') {
      throw new BuildError('Theme needs src/styles.css');
    }

    let importMapVerified: boolean | undefined;
    if (options.verifyImportMap && ui) {
      assertImportMap(ui, kind);
      importMapVerified = true;
    }

    const checksums: Record<string, string> = {};
    for (const a of [...artifacts].sort((x, y) => x.relPath.localeCompare(y.relPath))) checksums[a.relPath] = a.sha256;

    const rawManifest = JSON.parse(await readFile(validated.manifestPath, 'utf8')) as Record<string, unknown>;
    let marketplaceSignature: string | undefined;
    let manifestOut: Record<string, unknown>;
    if (kind === 'plugin') {
      const entrypoints: Record<string, string> = {
        server: runtime === 'wasm' ? 'dist/server.wasm' : 'dist/server.mjs',
      };
      if (ui) entrypoints.ui = 'dist/ui.esm.js';
      if (checksums['dist/styles.css']) entrypoints.styles = 'dist/styles.css';
      const { marketplaceSignature: _drop, ...rest } = rawManifest;
      manifestOut = { ...rest, entrypoints, checksums };
      if (options.signKey) {
        marketplaceSignature = signMarketplaceManifest(manifestOut, options.signKey);
        manifestOut.marketplaceSignature = marketplaceSignature;
      }
    } else {
      // Theme manifests stay exactly schema-compliant; digests live in checksums.json.
      manifestOut = rawManifest;
    }

    const checksumsDoc: Record<string, unknown> = { algorithm: 'sha256', files: checksums };
    if (kind === 'theme' && options.signKey) {
      marketplaceSignature = signMarketplaceManifest({ manifest: manifestOut, files: checksums }, options.signKey);
      checksumsDoc.marketplaceSignature = marketplaceSignature;
    }
    await writeFile(path.join(staging, 'manifest.json'), `${JSON.stringify(manifestOut, null, 2)}\n`, { mode: 0o644 });
    await writeFile(path.join(staging, 'checksums.json'), `${JSON.stringify(checksumsDoc, null, 2)}\n`, { mode: 0o644 });

    // Atomic install: swap the staged directory in, keeping the old one until the rename succeeds.
    await mkdir(path.dirname(finalOut), { recursive: true });
    const previous = `${finalOut}.previous-${process.pid}`;
    const hadPrevious = await exists(finalOut);
    if (hadPrevious) await rename(finalOut, previous);
    try {
      await rename(staging, finalOut);
    } catch (err) {
      if (hadPrevious) await rename(previous, finalOut);
      throw err;
    }
    if (hadPrevious) await rm(previous, { recursive: true, force: true });

    return {
      kind,
      slug: validated.slug,
      outDir: finalOut,
      manifestPath: path.join(finalOut, 'manifest.json'),
      checksumsPath: path.join(finalOut, 'checksums.json'),
      artifacts: Object.keys(checksums),
      checksums,
      securityReport,
      marketplaceSignature,
      importMapVerified,
      durationMs: performance.now() - started,
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function runBuildCommand(options: BuildCommandOptions): Promise<BuildCommandResult> {
  const result = await buildOnce(options);
  if (options.watch) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    fsWatch(path.join(path.resolve(options.entryDir), 'src'), { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        buildOnce({ ...options, outDir: result.outDir }).then(
          (r) => process.stdout.write(`mycms: rebuilt ${r.slug} in ${Math.round(r.durationMs)} ms\n`),
          (err: unknown) => process.stderr.write(`mycms: rebuild failed: ${(err as Error).message}\n`),
        );
      }, 100);
    });
  }
  return result;
}
