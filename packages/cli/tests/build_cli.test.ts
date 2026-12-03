import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ThemeManifestSchema } from '@sartham/sdk/themes';
import { parsePluginManifest } from '@cms/sandbox/manifest';
import { parseBuildCliArgs, runBuildCommand } from '../src/commands/build';
import { verifyMarketplaceSignature } from '../src/lib/validateManifest';
import { runCli } from '../src/index';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const starters = path.join(repoRoot, 'starters');
const noAudit = async () => [];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mycms-build-'));
  dirs.push(dir);
  return dir;
}

describe('parseBuildCliArgs', () => {
  it('parses every flag and rejects unknown ones', () => {
    const opts = parseBuildCliArgs(['--entry', 'a', '--out', 'b', '--watch', '--publish-check', '--verify-import-map', '--sign-key', 'k', '--minify']);
    expect(opts).toMatchObject({ watch: true, publishCheck: true, verifyImportMap: true, signKey: 'k', minify: true });
    expect(path.isAbsolute(opts.entryDir)).toBe(true);
    expect(parseBuildCliArgs([]).entryDir).toBe(process.cwd());
    expect(() => parseBuildCliArgs(['--nope'])).toThrow();
    expect(() => parseBuildCliArgs(['--entry'])).toThrow();
  });
});

describe('runBuildCommand', () => {
  it('builds the theme starter into an installable layout', async () => {
    const out = path.join(await temp(), 'themes', 'theme-shop-demo');
    const res = await runBuildCommand({
      entryDir: path.join(starters, 'theme-shop-demo'),
      outDir: out,
      publishCheck: true,
      verifyImportMap: true,
      auditHook: noAudit,
    });
    expect(res).toMatchObject({ kind: 'theme', slug: 'theme-shop-demo', importMapVerified: true });
    expect(res.artifacts).toEqual(['dist/styles.css', 'dist/ui.esm.js']);
    const manifest = JSON.parse(await readFile(res.manifestPath, 'utf8'));
    expect(() => ThemeManifestSchema.parse(manifest)).not.toThrow();
    const sums = JSON.parse(await readFile(res.checksumsPath, 'utf8'));
    expect(sums.files['dist/ui.esm.js']).toMatch(/^[a-f0-9]{64}$/);
    const ui = await readFile(path.join(out, 'dist/ui.esm.js'), 'utf8');
    expect(ui).not.toMatch(/ReactSharedInternals/);
    expect(await readFile(path.join(out, 'dist/styles.css'), 'utf8')).toContain('.bg-brand');
    expect(out.includes(`${path.sep}apps${path.sep}cms${path.sep}src`)).toBe(false);
  }, 30_000);

  it('builds the wasm plugin starter and signs the manifest', async () => {
    const out = path.join(await temp(), 'plugins', 'plugin-hello-world');
    const key = 's'.repeat(32);
    const res = await runBuildCommand({ entryDir: path.join(starters, 'plugin-hello-world'), outDir: out, signKey: key, verifyImportMap: true });
    expect(res.artifacts).toEqual(['dist/server.wasm', 'dist/ui.esm.js']);
    const manifest = JSON.parse(await readFile(res.manifestPath, 'utf8'));
    expect(parsePluginManifest(manifest).checksums?.['dist/server.wasm']).toBe(res.checksums['dist/server.wasm']);
    expect(verifyMarketplaceSignature(manifest, manifest.marketplaceSignature, key)).toBe(true);
  }, 30_000);

  it('emits server.mjs for a trusted plugin and blocks an unsafe one with --publish-check', async () => {
    const dir = await temp();
    const pkg = path.join(dir, 'pkg');
    await cp(path.join(starters, 'plugin-hello-world'), pkg, { recursive: true });
    const manifestPath = path.join(pkg, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, runtime: 'trusted' }));
    const ok = await runBuildCommand({ entryDir: pkg, outDir: path.join(dir, 'ok'), publishCheck: true, auditHook: noAudit });
    expect(ok.artifacts).toContain('dist/server.mjs');

    await writeFile(path.join(pkg, 'src', 'evil.ts'), "export const x = () => eval('1');");
    await expect(runBuildCommand({ entryDir: pkg, outDir: path.join(dir, 'bad'), publishCheck: true, auditHook: noAudit })).rejects.toThrow(/EVAL/);
  }, 30_000);

  it('fails --verify-import-map when the plugin UI imports a non-shim package', async () => {
    const dir = await temp();
    const pkg = path.join(dir, 'pkg');
    await cp(path.join(starters, 'plugin-hello-world'), pkg, { recursive: true });
    await writeFile(path.join(pkg, 'src', 'ui.tsx'), "import { jsxDEV } from 'react/jsx-dev-runtime';\nexport default () => jsxDEV('div', {});");
    await expect(runBuildCommand({ entryDir: pkg, outDir: path.join(dir, 'o'), verifyImportMap: true })).rejects.toThrow(/import map/);
  }, 30_000);
});

describe('runCli', () => {
  it('returns non-zero for unknown commands and failed builds', async () => {
    expect(await runCli(['nope'])).toBe(1);
    expect(await runCli(['build', '--entry', path.join(repoRoot, 'does-not-exist')])).toBe(1);
  });
});
